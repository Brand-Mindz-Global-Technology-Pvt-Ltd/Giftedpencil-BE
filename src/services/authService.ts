import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { OAuth2Client } from 'google-auth-library';
import { addToBlocklist } from '../utils/tokenBlocklist';
import { UserRepository } from '../repositories/userRepository';
import { OtpRepository } from '../repositories/otpRepository';
import { EmailService } from './emailService';
import {
  User,
  SafeUser,
  RegisterInput,
  LoginInput,
  ResetPasswordInput,
  JwtUserPayload,
  PasswordResetRecord,
  VerifyEmailOtpInput,
  ResendEmailOtpInput,
  InitiateEmailVerificationInput,
  CompleteVerifiedRegistrationInput
} from '../types/auth';
import { AuthValidator } from '../validators/authValidator';
import { getJwtSecret, isProductionEnv } from '../config/security';

const BCRYPT_SALT_ROUNDS = 10;
const RESET_TOKEN_EXPIRY_MS = 60 * 60 * 1000; // 1 hour
const OTP_EXPIRY_MS = 5 * 60 * 1000; // 5 minutes
const OTP_RESEND_COOLDOWN_MS = 60 * 1000; // 60 seconds
const OTP_MAX_ATTEMPTS = 5;
const VERIFIED_RESET_TOKEN_EXPIRY_MS = 15 * 60 * 1000; // 15 minutes

export class AuthService {
  /**
   * Helper to strip password hashes and return client-safe user objects
   */
  public static toSafeUser(user: User): SafeUser {
    const { password_hash: _hash, ...safe } = user;
    return safe;
  }

  /**
   * Register a new user in MySQL
   */
  public static async register(input: RegisterInput): Promise<{ user: SafeUser; message: string }> {
    const validation = AuthValidator.validateRegister(input);
    if (!validation.isValid) {
      const err: any = new Error('Registration validation failed');
      err.statusCode = 400;
      err.errors = validation.errors;
      throw err;
    }

    const cleanEmail = input.email.trim().toLowerCase();
    const cleanPhone = input.phone.trim().replace(/[\s-]/g, '');

    // Check duplicate email in MySQL
    const existingByEmail = await UserRepository.findUserByEmail(cleanEmail);
    if (existingByEmail) {
      const err: any = new Error('An account with this email address already exists.');
      err.statusCode = 400;
      err.field = 'email';
      throw err;
    }

    // Check duplicate phone in MySQL
    const existingByPhone = await UserRepository.findUserByPhone(cleanPhone);
    if (existingByPhone) {
      const err: any = new Error('An account with this phone number already exists.');
      err.statusCode = 400;
      err.field = 'phone';
      throw err;
    }

    // Securely hash password with bcrypt (10 salt rounds)
    const salt = await bcrypt.genSalt(BCRYPT_SALT_ROUNDS);
    const password_hash = await bcrypt.hash(input.password, salt);

    // Create user in MySQL
    const newUser = await UserRepository.createUser({
      name: input.name.trim(),
      email: cleanEmail,
      phone: cleanPhone,
      gender: input.gender || 'prefer_not_to_say',
      password_hash,
      avatar_url: `https://api.dicebear.com/7.x/adventurer/svg?seed=${encodeURIComponent(input.name.trim())}`,
      account_status: 'active'
    });

    return {
      user: this.toSafeUser(newUser),
      message: 'Account registered successfully.'
    };
  }

  /**
   * User login with credential verification against MySQL and JWT generation
   */
  public static async login(input: LoginInput): Promise<{
    user: SafeUser;
    token: string;
    token_type: string;
    expires_in: string;
  }> {
    const validation = AuthValidator.validateLogin(input);
    if (!validation.isValid) {
      const err: any = new Error('Login validation failed');
      err.statusCode = 400;
      err.errors = validation.errors;
      throw err;
    }

    const cleanEmail = input.email.trim().toLowerCase();
    // Lookup user in MySQL
    const user = await UserRepository.findUserByEmail(cleanEmail);

    if (!user) {
      const err: any = new Error('Invalid email or password.');
      err.statusCode = 401;
      throw err;
    }

    // Check account status: reject inactive or suspended users
    if (user.account_status && user.account_status !== 'active') {
      const err: any = new Error('Account is inactive or suspended. Please contact customer support.');
      err.statusCode = 401;
      throw err;
    }

    // Check if account has a password_hash (Google-only accounts do not)
    if (!user.password_hash) {
      const err: any = new Error(
        'This account was created with Google Sign-In. Please sign in using the "Continue with Google" button.'
      );
      err.statusCode = 400;
      err.code = 'GOOGLE_AUTH_REQUIRED';
      throw err;
    }

    // Securely compare password hash using bcrypt
    const isPasswordValid = await bcrypt.compare(input.password, user.password_hash);
    if (!isPasswordValid) {
      const err: any = new Error('Invalid email or password.');
      err.statusCode = 401;
      throw err;
    }

    // Generate JWT access token with expiry based on rememberMe (24h default, 7d rememberMe)
    const expiresIn: string = input.rememberMe ? '7d' : '24h';
    const payload: JwtUserPayload = {
      userId: user.id,
      email: user.email,
      name: user.name
    };

    const token = jwt.sign(payload, getJwtSecret(), {
      expiresIn: expiresIn as any
    });

    return {
      user: this.toSafeUser(user),
      token,
      token_type: 'Bearer',
      expires_in: expiresIn
    };
  }

  /**
   * Logout user by revoking token in blocklist
   */
  public static logout(token: string): { success: boolean; message: string } {
    if (!token) {
      const err: any = new Error('Token is required for logout.');
      err.statusCode = 400;
      throw err;
    }

    addToBlocklist(token);

    return {
      success: true,
      message: 'Logged out successfully.'
    };
  }

  /**
   * Request password reset token.
   * Constant generic message prevents account enumeration attacks.
   * Reset token hash (SHA-256) is stored in MySQL password_reset_tokens table.
   */
  public static async forgotPassword(email: string): Promise<{
    success: boolean;
    message: string;
    dev_reset_token?: string;
  }> {
    const validation = AuthValidator.validateForgotPassword({ email });
    if (!validation.isValid) {
      const err: any = new Error('Email validation failed');
      err.statusCode = 400;
      err.errors = validation.errors;
      throw err;
    }

    const cleanEmail = email.trim().toLowerCase();
    const user = await UserRepository.findUserByEmail(cleanEmail);

    const genericMessage =
      'If an account exists with this email address, password reset instructions have been sent.';

    if (!user) {
      // Do not reveal email absence
      return {
        success: true,
        message: genericMessage
      };
    }

    // Generate cryptographically secure reset token (64-char hex)
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const expiresAt = new Date(Date.now() + RESET_TOKEN_EXPIRY_MS);

    // If user has a numeric MySQL ID, store token in MySQL password_reset_tokens
    const numId = Number(String(user.id).replace(/\D/g, ''));
    if (!isNaN(numId) && numId > 0) {
      await UserRepository.createPasswordResetToken(numId, tokenHash, expiresAt);
    }

    const response: { success: boolean; message: string; dev_reset_token?: string } = {
      success: true,
      message: genericMessage
    };

    // In development or test mode, provide dev_reset_token for automated testing
    if (!isProductionEnv()) {
      response.dev_reset_token = rawToken;
    }

    return response;
  }

  /**
   * Reset user password with token.
   * Verifies SHA-256 token hash from MySQL, updates password, and marks token consumed.
   */
  public static async resetPassword(input: ResetPasswordInput): Promise<{ success: boolean; message: string }> {
    const validation = AuthValidator.validateResetPassword(input);
    if (!validation.isValid) {
      const err: any = new Error('Password reset validation failed');
      err.statusCode = 400;
      err.errors = validation.errors;
      throw err;
    }

    const rawToken = input.token.trim();
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

    // 1. Try finding token in MySQL password_reset_tokens table
    const mysqlToken = await UserRepository.findPasswordResetToken(tokenHash);

    if (mysqlToken) {
      if (mysqlToken.is_used) {
        const err: any = new Error('Invalid or already used password reset token.');
        err.statusCode = 400;
        throw err;
      }

      if (new Date() > mysqlToken.expires_at) {
        const err: any = new Error('Password reset token has expired. Please request a new one.');
        err.statusCode = 400;
        throw err;
      }

      if (mysqlToken.account_status && mysqlToken.account_status !== 'active') {
        const err: any = new Error('Account associated with this token is not active.');
        err.statusCode = 400;
        throw err;
      }

      // Securely hash new password with bcrypt
      const salt = await bcrypt.genSalt(BCRYPT_SALT_ROUNDS);
      const newHash = await bcrypt.hash(input.password, salt);

      // Atomically update password and mark token used in MySQL
      const consumed = await UserRepository.consumePasswordResetToken(mysqlToken.id, mysqlToken.user_id, newHash);
      if (!consumed) {
        const err: any = new Error('Invalid, expired, or already used password reset token.');
        err.statusCode = 400;
        throw err;
      }

      return {
        success: true,
        message: 'Password has been reset successfully. You can now log in with your new password.'
      };
    }

    const err: any = new Error('Invalid or already used password reset token.');
    err.statusCode = 400;
    throw err;
  }

  /**
   * Retrieve current authenticated user from MySQL
   */
  public static async getCurrentUser(userId: string): Promise<SafeUser> {
    const numId = Number(String(userId).replace(/\D/g, ''));
    let user: User | null = null;
    if (!isNaN(numId) && numId > 0) {
      user = await UserRepository.findUserById(numId);
    }

    if (!user) {
      const err: any = new Error('User not found.');
      err.statusCode = 404;
      throw err;
    }

    if (user.account_status && user.account_status !== 'active') {
      const err: any = new Error('User account is deactivated or suspended.');
      err.statusCode = 401;
      throw err;
    }

    return this.toSafeUser(user);
  }

  /**
   * Authenticate customer using Google Identity Services ID Token
   */
  public static async loginWithGoogle(idToken: string): Promise<{
    user: SafeUser;
    token: string;
    token_type: string;
    expires_in: string;
  }> {
    const googleClientId = process.env.GOOGLE_CLIENT_ID;
    if (!googleClientId) {
      const err: any = new Error('Google OAuth is not configured on the server (missing GOOGLE_CLIENT_ID).');
      err.statusCode = 500;
      throw err;
    }

    const client = new OAuth2Client(googleClientId);
    let payload;
    try {
      const ticket = await client.verifyIdToken({
        idToken,
        audience: googleClientId,
      });
      payload = ticket.getPayload();
    } catch (verifyErr: any) {
      const err: any = new Error(`Invalid Google ID token: ${verifyErr.message || 'Verification failed'}`);
      err.statusCode = 401;
      throw err;
    }

    if (!payload || !payload.email) {
      const err: any = new Error('Invalid Google token: email payload missing.');
      err.statusCode = 401;
      throw err;
    }

    if (!payload.email_verified) {
      const err: any = new Error('Google account email is not verified.');
      err.statusCode = 403;
      throw err;
    }

    const cleanEmail = payload.email.trim().toLowerCase();
    const googleSub = String(payload.sub || '').trim();
    if (!googleSub) {
      const err: any = new Error('Invalid Google token: user subject identifier missing.');
      err.statusCode = 401;
      throw err;
    }

    let user: User | null = null;

    // 1. Existing Google account: find by google_id
    user = await UserRepository.findUserByGoogleId(googleSub);

    if (user) {
      // Verify account status
      if (user.account_status && user.account_status !== 'active') {
        const err: any = new Error('Account is inactive or suspended. Please contact customer support.');
        err.statusCode = 401;
        throw err;
      }
    } else {
      // 2. Existing local customer using Google for the first time: find by verified email
      const existingByEmail = await UserRepository.findUserByEmail(cleanEmail);

      if (existingByEmail) {
        // Verify account status before linking or logging in
        if (existingByEmail.account_status && existingByEmail.account_status !== 'active') {
          const err: any = new Error('Account is inactive or suspended. Please contact customer support.');
          err.statusCode = 401;
          throw err;
        }

        // Do not overwrite an existing google_id belonging to another account
        if (existingByEmail.google_id && existingByEmail.google_id !== googleSub) {
          const err: any = new Error('This customer account is already linked to a different Google identity.');
          err.statusCode = 409;
          err.code = 'GOOGLE_ACCOUNT_CONFLICT';
          throw err;
        }

        // Safely link Google identity to existing local account
        // Preserves existing password_hash, phone, name, and auth_provider ('local')
        user = await UserRepository.linkGoogleAccount(
          existingByEmail.id,
          googleSub,
          payload.picture
        );
      } else {
        // 3. New Google customer: automatically create new account and sign in
        const displayName = payload.name?.trim() || cleanEmail.split('@')[0];
        user = await UserRepository.createGoogleUser({
          name: displayName,
          email: cleanEmail,
          google_id: googleSub,
          avatar_url: payload.picture
        });
      }
    }

    // Generate standard session JWT matching existing authentication
    const jwtPayload: JwtUserPayload = {
      userId: user.id,
      email: user.email,
      name: user.name
    };

    const token = jwt.sign(jwtPayload, getJwtSecret(), {
      expiresIn: '24h'
    });

    return {
      user: this.toSafeUser(user),
      token,
      token_type: 'Bearer',
      expires_in: '24h'
    };
  }

  /**
   * Generate a cryptographically secure 6-digit numeric OTP
   */
  private static generateNumericOtp(): string {
    return crypto.randomInt(100000, 1000000).toString();
  }

  /**
   * Resolve dedicated OTP HMAC secret from environment.
   * Fails closed if missing (never falls back to JWT_SECRET or a hardcoded string).
   */
  private static getOtpHmacSecret(): string {
    const secret = (process.env.OTP_HMAC_SECRET || '').trim();
    if (!secret) {
      const err: any = new Error(
        'OTP verification service is not configured on the server (missing OTP_HMAC_SECRET).'
      );
      err.statusCode = 500;
      err.code = 'OTP_HMAC_NOT_CONFIGURED';
      throw err;
    }
    return secret;
  }

  /**
   * Compute a keyed HMAC-SHA256 hash of a 6-digit OTP bound to purpose and email
   */
  private static hashOtp(
    purpose: 'register' | 'register_email' | 'password_reset',
    email: string,
    otp: string
  ): string {
    const hmacSecret = this.getOtpHmacSecret();
    return crypto
      .createHmac('sha256', hmacSecret)
      .update(`${purpose}:${email.trim().toLowerCase()}:${otp.trim()}`)
      .digest('hex');
  }

  private static createOtpAttemptFailureError(attempts: number): Error {
    if (attempts >= OTP_MAX_ATTEMPTS) {
      const err: any = new Error(
        'Maximum verification attempts exceeded. Please request a new verification code.'
      );
      err.statusCode = 429;
      err.code = 'OTP_MAX_ATTEMPTS_EXCEEDED';
      return err;
    }

    const attemptsRemaining = Math.max(0, OTP_MAX_ATTEMPTS - attempts);
    const err: any = new Error('Invalid verification code. Please check your email and try again.');
    err.statusCode = 400;
    err.code = 'INVALID_OTP';
    err.attemptsRemaining = attemptsRemaining;
    return err;
  }

  private static signCustomerSession(user: User, message: string): {
    user: SafeUser;
    token: string;
    token_type: string;
    expires_in: string;
    message: string;
  } {
    const jwtPayload: JwtUserPayload = {
      userId: user.id,
      email: user.email,
      name: user.name
    };

    const token = jwt.sign(jwtPayload, getJwtSecret(), {
      expiresIn: '24h'
    });

    return {
      user: this.toSafeUser(user),
      token,
      token_type: 'Bearer',
      expires_in: '24h',
      message
    };
  }

  /**
   * Step 1 of Email-OTP Registration:
   * Validate input, check duplicates, hash password, stage pending registration atomically,
   * and send 6-digit verification code via Gmail SMTP with safe compensating rollback on failure.
   */
  public static async initiateRegistrationOtp(input: RegisterInput): Promise<{
    message: string;
    email: string;
    expiresInSeconds: number;
    resendCooldownSeconds: number;
  }> {
    const validation = AuthValidator.validateRegister(input);
    if (!validation.isValid) {
      const err: any = new Error('Registration validation failed');
      err.statusCode = 400;
      err.errors = validation.errors;
      throw err;
    }

    const cleanEmail = input.email.trim().toLowerCase();
    const cleanPhone = input.phone.trim().replace(/[\s-]/g, '');

    const existingByEmail = await UserRepository.findUserByEmail(cleanEmail);
    if (existingByEmail) {
      const err: any = new Error('An account with this email address already exists.');
      err.statusCode = 400;
      err.field = 'email';
      throw err;
    }

    const existingByPhone = await UserRepository.findUserByPhone(cleanPhone);
    if (existingByPhone) {
      const err: any = new Error('An account with this phone number already exists.');
      err.statusCode = 400;
      err.field = 'phone';
      throw err;
    }

    const otp = this.generateNumericOtp();
    const otp_hash = this.hashOtp('register', cleanEmail, otp);

    // Hash password before staging — plaintext password is never persisted
    const salt = await bcrypt.genSalt(BCRYPT_SALT_ROUNDS);
    const password_hash = await bcrypt.hash(input.password, salt);

    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    const expiresAt = new Date(now.getTime() + OTP_EXPIRY_MS);

    const { staged, previousSnapshot } = await OtpRepository.stagePendingRegistrationWithCooldown({
      email: cleanEmail,
      phone: cleanPhone,
      name: input.name.trim(),
      gender: input.gender || 'prefer_not_to_say',
      password_hash,
      otp_hash,
      expires_at: expiresAt,
      last_sent_at: now,
      cooldownMs: OTP_RESEND_COOLDOWN_MS
    });

    try {
      await EmailService.sendRegistrationOtpEmail({
        to: cleanEmail,
        name: input.name.trim(),
        otp,
        expiresInMinutes: 5
      });
    } catch (emailErr) {
      // Compensating rollback without holding a DB lock during SMTP; guarded by current OTP hash
      if (!previousSnapshot) {
        await OtpRepository.deletePendingRegistrationIfOtpMatches(staged.id, otp_hash).catch(() => {});
      } else {
        await OtpRepository.restorePendingRegistrationIfMatches({
          id: staged.id,
          expectedCurrentOtpHash: otp_hash,
          expectedCurrentLastSentAt: staged.last_sent_at,
          previous: previousSnapshot
        }).catch(() => {});
      }
      throw emailErr;
    }

    return {
      message: 'Verification code sent to your email address.',
      email: cleanEmail,
      expiresInSeconds: OTP_EXPIRY_MS / 1000,
      resendCooldownSeconds: OTP_RESEND_COOLDOWN_MS / 1000
    };
  }

  /**
   * Resend Registration OTP after enforcing 60-second cooldown under lock.
   * Preserves previous OTP and cooldown on SMTP failure via conditional snapshot restore.
   */
  public static async resendRegistrationOtp(input: ResendEmailOtpInput): Promise<{
    message: string;
    email: string;
    expiresInSeconds: number;
    resendCooldownSeconds: number;
  }> {
    const validation = AuthValidator.validateEmailOnly(input);
    if (!validation.isValid) {
      const err: any = new Error('Email validation failed');
      err.statusCode = 400;
      err.errors = validation.errors;
      throw err;
    }

    const cleanEmail = input.email.trim().toLowerCase();

    const existingUser = await UserRepository.findUserByEmail(cleanEmail);
    if (existingUser) {
      const err: any = new Error('An account with this email address already exists.');
      err.statusCode = 400;
      err.field = 'email';
      throw err;
    }

    const otp = this.generateNumericOtp();
    const otp_hash = this.hashOtp('register', cleanEmail, otp);
    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    const expiresAt = new Date(now.getTime() + OTP_EXPIRY_MS);

    const rotation = await OtpRepository.rotatePendingRegistrationOtpWithCooldown({
      email: cleanEmail,
      newOtpHash: otp_hash,
      expiresAt,
      lastSentAt: now,
      cooldownMs: OTP_RESEND_COOLDOWN_MS
    });

    if (!rotation) {
      const err: any = new Error(
        'No pending registration found for this email address. Please submit the registration form first.'
      );
      err.statusCode = 404;
      err.code = 'PENDING_REGISTRATION_NOT_FOUND';
      throw err;
    }

    try {
      await EmailService.sendRegistrationOtpEmail({
        to: cleanEmail,
        name: rotation.updated.name,
        otp,
        expiresInMinutes: 5
      });
    } catch (emailErr) {
      await OtpRepository.restorePendingRegistrationIfMatches({
        id: rotation.updated.id,
        expectedCurrentOtpHash: otp_hash,
        expectedCurrentLastSentAt: rotation.updated.last_sent_at,
        previous: rotation.previousSnapshot
      }).catch(() => {});
      throw emailErr;
    }

    return {
      message: 'A new verification code has been sent to your email address.',
      email: cleanEmail,
      expiresInSeconds: OTP_EXPIRY_MS / 1000,
      resendCooldownSeconds: OTP_RESEND_COOLDOWN_MS / 1000
    };
  }

  /**
   * Step 2 of Email-OTP Registration:
   * Atomically verify 6-digit OTP under InnoDB row lock (5m expiry, max 5 attempts)
   * and activate customer account inside one transaction.
   */
  public static async verifyRegistrationOtp(input: VerifyEmailOtpInput): Promise<{
    user: SafeUser;
    token: string;
    token_type: string;
    expires_in: string;
    message: string;
  }> {
    const validation = AuthValidator.validateEmailOtp(input);
    if (!validation.isValid) {
      const err: any = new Error('Verification validation failed');
      err.statusCode = 400;
      err.errors = validation.errors;
      throw err;
    }

    const cleanEmail = input.email.trim().toLowerCase();
    const cleanOtp = input.otp.trim();
    const candidateOtpHash = this.hashOtp('register', cleanEmail, cleanOtp);

    const outcome = await OtpRepository.verifyAndConsumePendingRegistration({
      email: cleanEmail,
      candidateOtpHash,
      maxAttempts: OTP_MAX_ATTEMPTS
    });

    if (outcome.status === 'NOT_FOUND') {
      const err: any = new Error(
        'No pending registration found or verification has already been completed.'
      );
      err.statusCode = 400;
      err.code = 'PENDING_REGISTRATION_NOT_FOUND';
      throw err;
    }

    if (outcome.status === 'MAX_ATTEMPTS') {
      const err: any = new Error(
        'Maximum verification attempts exceeded. Please request a new verification code.'
      );
      err.statusCode = 429;
      err.code = 'OTP_MAX_ATTEMPTS_EXCEEDED';
      throw err;
    }

    if (outcome.status === 'EXPIRED') {
      const err: any = new Error(
        'Verification code has expired. Please request a new verification code.'
      );
      err.statusCode = 400;
      err.code = 'OTP_EXPIRED';
      throw err;
    }

    if (outcome.status === 'INVALID_OTP') {
      if (outcome.attempts >= OTP_MAX_ATTEMPTS) {
        const err: any = new Error(
          'Maximum verification attempts exceeded. Please request a new verification code.'
        );
        err.statusCode = 429;
        err.code = 'OTP_MAX_ATTEMPTS_EXCEEDED';
        throw err;
      }

      const attemptsRemaining = Math.max(0, OTP_MAX_ATTEMPTS - outcome.attempts);
      const err: any = new Error('Invalid verification code. Please check your email and try again.');
      err.statusCode = 400;
      err.code = 'INVALID_OTP';
      err.attemptsRemaining = attemptsRemaining;
      throw err;
    }

    const user = outcome.user;

    const jwtPayload: JwtUserPayload = {
      userId: user.id,
      email: user.email,
      name: user.name
    };

    const token = jwt.sign(jwtPayload, getJwtSecret(), {
      expiresIn: '24h'
    });

    return {
      user: this.toSafeUser(user),
      token,
      token_type: 'Bearer',
      expires_in: '24h',
      message: 'Email verified and account registered successfully.'
    };
  }

  /**
   * Send (or resend after 60s cooldown) a Forgot-Password 6-digit OTP via Gmail SMTP.
   * Uses a generic non-enumerating response when the email does not exist or is inactive.
   * Preserves previously valid OTPs and avoids cooldown lockout if SMTP delivery fails.
   */
  public static async sendForgotPasswordOtp(input: ResendEmailOtpInput): Promise<{
    success: boolean;
    message: string;
    expiresInSeconds: number;
    resendCooldownSeconds: number;
  }> {
    const validation = AuthValidator.validateEmailOnly(input);
    if (!validation.isValid) {
      const err: any = new Error('Email validation failed');
      err.statusCode = 400;
      err.errors = validation.errors;
      throw err;
    }

    const cleanEmail = input.email.trim().toLowerCase();
    const genericMessage =
      'If an account exists with this email address, a verification code has been sent.';

    const user = await UserRepository.findUserByEmail(cleanEmail);
    if (!user || (user.account_status && user.account_status !== 'active')) {
      return {
        success: true,
        message: genericMessage,
        expiresInSeconds: OTP_EXPIRY_MS / 1000,
        resendCooldownSeconds: OTP_RESEND_COOLDOWN_MS / 1000
      };
    }

    const numId = Number(String(user.id).replace(/\D/g, ''));
    if (!isNaN(numId) && numId > 0) {
      const otp = this.generateNumericOtp();
      const otp_hash = this.hashOtp('password_reset', cleanEmail, otp);
      const now = new Date(Math.floor(Date.now() / 1000) * 1000);
      const expiresAt = new Date(now.getTime() + OTP_EXPIRY_MS);

      const newOtpId = await OtpRepository.createPendingResetOtpWithCooldown({
        userId: numId,
        email: cleanEmail,
        otp_hash,
        expires_at: expiresAt,
        last_sent_at: now,
        cooldownMs: OTP_RESEND_COOLDOWN_MS
      });

      try {
        await EmailService.sendPasswordResetOtpEmail({
          to: cleanEmail,
          name: user.name,
          otp,
          expiresInMinutes: 5
        });
      } catch (emailErr) {
        // Delete only the undelivered OTP row; previous valid OTPs remain intact and retry is immediate
        await OtpRepository.deleteResetOtpByIdIfUnused(newOtpId).catch(() => {});
        throw emailErr;
      }

      // Only invalidate older OTPs after Gmail SMTP delivery succeeds
      await OtpRepository.invalidateOlderResetOtps(numId, newOtpId);
    }

    return {
      success: true,
      message: genericMessage,
      expiresInSeconds: OTP_EXPIRY_MS / 1000,
      resendCooldownSeconds: OTP_RESEND_COOLDOWN_MS / 1000
    };
  }

  /**
   * Atomically verify Forgot-Password 6-digit OTP under InnoDB row lock and issue
   * a short-lived single-use reset token compatible with `POST /api/auth/reset-password`.
   */
  public static async verifyForgotPasswordOtp(input: VerifyEmailOtpInput): Promise<{
    success: boolean;
    message: string;
    resetToken: string;
  }> {
    const validation = AuthValidator.validateEmailOtp(input);
    if (!validation.isValid) {
      const err: any = new Error('Verification validation failed');
      err.statusCode = 400;
      err.errors = validation.errors;
      throw err;
    }

    const cleanEmail = input.email.trim().toLowerCase();
    const cleanOtp = input.otp.trim();
    const candidateOtpHash = this.hashOtp('password_reset', cleanEmail, cleanOtp);

    const rawResetToken = crypto.randomBytes(32).toString('hex');
    const resetTokenHash = crypto.createHash('sha256').update(rawResetToken).digest('hex');
    const resetTokenExpiresAt = new Date(Date.now() + VERIFIED_RESET_TOKEN_EXPIRY_MS);

    const outcome = await OtpRepository.verifyAndConsumeResetOtp({
      email: cleanEmail,
      candidateOtpHash,
      maxAttempts: OTP_MAX_ATTEMPTS,
      resetTokenHash,
      resetTokenExpiresAt
    });

    if (outcome.status === 'MAX_ATTEMPTS') {
      const err: any = new Error(
        'Maximum verification attempts exceeded. Please request a new verification code.'
      );
      err.statusCode = 429;
      err.code = 'OTP_MAX_ATTEMPTS_EXCEEDED';
      throw err;
    }

    if (
      outcome.status === 'NOT_FOUND' ||
      outcome.status === 'ALREADY_USED' ||
      outcome.status === 'INACTIVE_USER'
    ) {
      const err: any = new Error('Invalid or expired verification code.');
      err.statusCode = 400;
      err.code = 'INVALID_OR_EXPIRED_OTP';
      throw err;
    }

    if (outcome.status === 'EXPIRED') {
      const err: any = new Error(
        'Verification code has expired. Please request a new verification code.'
      );
      err.statusCode = 400;
      err.code = 'OTP_EXPIRED';
      throw err;
    }

    if (outcome.status === 'INVALID_OTP') {
      if (outcome.attempts >= OTP_MAX_ATTEMPTS) {
        const err: any = new Error(
          'Maximum verification attempts exceeded. Please request a new verification code.'
        );
        err.statusCode = 429;
        err.code = 'OTP_MAX_ATTEMPTS_EXCEEDED';
        throw err;
      }

      const attemptsRemaining = Math.max(0, OTP_MAX_ATTEMPTS - outcome.attempts);
      const err: any = new Error('Invalid verification code. Please check your email and try again.');
      err.statusCode = 400;
      err.code = 'INVALID_OTP';
      err.attemptsRemaining = attemptsRemaining;
      throw err;
    }

    return {
      success: true,
      message: 'Verification successful. You can now set a new password.',
      resetToken: rawResetToken
    };
  }

  /**
   * Two-step Registration (Step 1A): Initiate email-only OTP using name and email.
   */
  public static async initiateEmailVerification(input: InitiateEmailVerificationInput): Promise<{
    message: string;
    email: string;
    expiresInSeconds: number;
    resendCooldownSeconds: number;
  }> {
    const validation = AuthValidator.validateInitiateEmailVerification(input);
    if (!validation.isValid) {
      const err: any = new Error('Email verification validation failed');
      err.statusCode = 400;
      err.errors = validation.errors;
      throw err;
    }

    const cleanEmail = input.email.trim().toLowerCase();
    const cleanName = input.name.trim();

    const existingByEmail = await UserRepository.findUserByEmail(cleanEmail);
    if (existingByEmail) {
      const err: any = new Error('An account with this email address already exists.');
      err.statusCode = 400;
      err.field = 'email';
      throw err;
    }

    const otp = this.generateNumericOtp();
    const otp_hash = this.hashOtp('register_email', cleanEmail, otp);
    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    const otp_expires_at = new Date(now.getTime() + OTP_EXPIRY_MS);

    const { staged, previousSnapshot } = await OtpRepository.stageEmailVerificationWithCooldown({
      email: cleanEmail,
      name: cleanName,
      otp_hash,
      otp_expires_at,
      last_sent_at: now,
      cooldownMs: OTP_RESEND_COOLDOWN_MS
    });

    try {
      await EmailService.sendRegistrationOtpEmail({
        to: cleanEmail,
        name: cleanName,
        otp,
        expiresInMinutes: 5
      });
    } catch (emailErr) {
      if (!previousSnapshot) {
        await OtpRepository.deleteEmailVerificationIfOtpMatches(staged.id, otp_hash).catch(() => {});
      } else {
        await OtpRepository.restoreEmailVerificationIfMatches({
          id: staged.id,
          expectedCurrentOtpHash: otp_hash,
          expectedCurrentLastSentAt: staged.last_sent_at,
          previous: previousSnapshot
        }).catch(() => {});
      }
      throw emailErr;
    }

    return {
      message: 'Verification code sent to your email address.',
      email: cleanEmail,
      expiresInSeconds: OTP_EXPIRY_MS / 1000,
      resendCooldownSeconds: OTP_RESEND_COOLDOWN_MS / 1000
    };
  }

  /**
   * Two-step Registration (Step 1B): Resend email-only registration OTP after 60s cooldown.
   */
  public static async resendEmailVerificationOtp(input: ResendEmailOtpInput): Promise<{
    message: string;
    email: string;
    expiresInSeconds: number;
    resendCooldownSeconds: number;
  }> {
    const validation = AuthValidator.validateEmailOnly(input);
    if (!validation.isValid) {
      const err: any = new Error('Email validation failed');
      err.statusCode = 400;
      err.errors = validation.errors;
      throw err;
    }

    const cleanEmail = input.email.trim().toLowerCase();

    const existingUser = await UserRepository.findUserByEmail(cleanEmail);
    if (existingUser) {
      const err: any = new Error('An account with this email address already exists.');
      err.statusCode = 400;
      err.field = 'email';
      throw err;
    }

    const otp = this.generateNumericOtp();
    const otp_hash = this.hashOtp('register_email', cleanEmail, otp);
    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    const otpExpiresAt = new Date(now.getTime() + OTP_EXPIRY_MS);

    const rotation = await OtpRepository.rotateEmailVerificationOtpWithCooldown({
      email: cleanEmail,
      newOtpHash: otp_hash,
      otpExpiresAt,
      lastSentAt: now,
      cooldownMs: OTP_RESEND_COOLDOWN_MS
    });

    if (!rotation) {
      const err: any = new Error(
        'No pending email verification found for this email address. Please click Verify first.'
      );
      err.statusCode = 404;
      err.code = 'PENDING_REGISTRATION_NOT_FOUND';
      throw err;
    }

    try {
      await EmailService.sendRegistrationOtpEmail({
        to: cleanEmail,
        name: rotation.updated.name,
        otp,
        expiresInMinutes: 5
      });
    } catch (emailErr) {
      await OtpRepository.restoreEmailVerificationIfMatches({
        id: rotation.updated.id,
        expectedCurrentOtpHash: otp_hash,
        expectedCurrentLastSentAt: rotation.updated.last_sent_at,
        previous: rotation.previousSnapshot
      }).catch(() => {});
      throw emailErr;
    }

    return {
      message: 'A new verification code has been sent to your email address.',
      email: cleanEmail,
      expiresInSeconds: OTP_EXPIRY_MS / 1000,
      resendCooldownSeconds: OTP_RESEND_COOLDOWN_MS / 1000
    };
  }

  /**
   * Two-step Registration (Step 1C): Verify 6-digit email OTP and issue a short-lived
   * single-use verification token bound to the email & name. Does NOT create a user or JWT.
   */
  public static async verifyEmailVerificationOtp(input: VerifyEmailOtpInput): Promise<{
    success: boolean;
    message: string;
    email: string;
    verificationToken: string;
    tokenExpiresInSeconds: number;
  }> {
    const validation = AuthValidator.validateEmailOtp(input);
    if (!validation.isValid) {
      const err: any = new Error('Verification validation failed');
      err.statusCode = 400;
      err.errors = validation.errors;
      throw err;
    }

    const cleanEmail = input.email.trim().toLowerCase();
    const cleanOtp = input.otp.trim();
    const candidateOtpHash = this.hashOtp('register_email', cleanEmail, cleanOtp);

    const rawVerificationToken = crypto.randomBytes(32).toString('hex');
    const verificationTokenHash = crypto
      .createHash('sha256')
      .update(rawVerificationToken)
      .digest('hex');
    const tokenExpiresAt = new Date(Date.now() + VERIFIED_RESET_TOKEN_EXPIRY_MS);

    const outcome = await OtpRepository.verifyEmailVerificationOtp({
      email: cleanEmail,
      candidateOtpHash,
      maxAttempts: OTP_MAX_ATTEMPTS,
      verificationTokenHash,
      tokenExpiresAt
    });

    if (outcome.status === 'ALREADY_REGISTERED') {
      const err: any = new Error('An account with this email address already exists.');
      err.statusCode = 409;
      err.code = 'DUPLICATE_EMAIL';
      err.field = 'email';
      throw err;
    }

    if (outcome.status === 'NOT_FOUND') {
      const err: any = new Error(
        'No active email verification request found. Please verify your email again.'
      );
      err.statusCode = 400;
      err.code = 'PENDING_REGISTRATION_NOT_FOUND';
      throw err;
    }

    if (outcome.status === 'MAX_ATTEMPTS') {
      const err: any = new Error(
        'Maximum verification attempts exceeded. Please request a new verification code.'
      );
      err.statusCode = 429;
      err.code = 'OTP_MAX_ATTEMPTS_EXCEEDED';
      throw err;
    }

    if (outcome.status === 'EXPIRED') {
      const err: any = new Error(
        'Verification code has expired. Please request a new verification code.'
      );
      err.statusCode = 400;
      err.code = 'OTP_EXPIRED';
      throw err;
    }

    if (outcome.status === 'INVALID_OTP') {
      throw this.createOtpAttemptFailureError(outcome.attempts);
    }

    return {
      success: true,
      message: 'Email verified successfully. Please complete your registration details.',
      email: outcome.email,
      verificationToken: rawVerificationToken,
      tokenExpiresInSeconds: VERIFIED_RESET_TOKEN_EXPIRY_MS / 1000
    };
  }

  /**
   * Two-step Registration (Step 2D): Complete account creation with remaining profile details
   * and the server-issued single-use verification token inside one DB transaction.
   */
  public static async completeVerifiedRegistration(input: CompleteVerifiedRegistrationInput): Promise<{
    user: SafeUser;
    token: string;
    token_type: string;
    expires_in: string;
    message: string;
  }> {
    const validation = AuthValidator.validateCompleteVerifiedRegistration(input);
    if (!validation.isValid) {
      const err: any = new Error('Registration validation failed');
      err.statusCode = 400;
      err.errors = validation.errors;
      throw err;
    }

    const cleanEmail = input.email.trim().toLowerCase();
    const cleanName = input.name.trim();
    const rawToken = input.verificationToken.trim();
    const verificationTokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

    const salt = await bcrypt.genSalt(BCRYPT_SALT_ROUNDS);
    const password_hash = await bcrypt.hash(input.password, salt);

    const user = await OtpRepository.completeVerifiedRegistration({
      name: cleanName,
      email: cleanEmail,
      verificationTokenHash,
      phone: input.phone.trim().replace(/[\s-]/g, ''),
      gender: input.gender || 'prefer_not_to_say',
      password_hash
    });

    return this.signCustomerSession(
      user,
      'Email verified and account registered successfully.'
    );
  }
}
