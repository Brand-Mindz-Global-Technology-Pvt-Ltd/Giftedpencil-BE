/**
 * Authentication and User Domain Interfaces
 */

export interface UserPreferences {
  newsletter_subscribed?: boolean;
  sms_updates?: boolean;
  favorite_categories?: string[];
}

export interface User {
  id: string;
  user_uuid?: string;
  name: string;
  email: string;
  google_id?: string | null;
  phone?: string | null;
  gender: 'female' | 'male' | 'prefer_not_to_say' | string;
  password_hash?: string | null;
  avatar_url?: string | null;
  newsletter_subscribed?: boolean;
  sms_updates?: boolean;
  preferences?: UserPreferences;
  account_status?: 'active' | 'inactive' | 'suspended';
  auth_provider?: 'local' | 'google';
  created_at: string;
  updated_at: string;
}

export type SafeUser = Omit<User, 'password_hash'>;

export interface RegisterInput {
  name: string;
  email: string;
  phone: string;
  gender?: 'female' | 'male' | 'prefer_not_to_say' | string;
  password: string;
  confirmPassword: string;
}

export interface LoginInput {
  email: string;
  password: string;
  rememberMe?: boolean;
}

export interface ForgotPasswordInput {
  email: string;
}

export interface ResetPasswordInput {
  token: string;
  password: string;
  confirmPassword: string;
}

export interface JwtUserPayload {
  userId: string;
  email: string;
  name: string;
  iat?: number;
  exp?: number;
}

export interface PasswordResetRecord {
  email: string;
  token: string;
  expires_at: number; // Unix timestamp in ms
  created_at: string;
  used: boolean;
}

export interface GoogleAuthInput {
  idToken: string;
}

export interface GoogleTokenPayload {
  sub: string;
  email: string;
  email_verified?: boolean;
  name?: string;
  picture?: string;
}

export interface VerifyEmailOtpInput {
  email: string;
  otp: string;
}

export interface ResendEmailOtpInput {
  email: string;
}

export interface PendingRegistrationRecord {
  id: number;
  email: string;
  phone: string;
  name: string;
  gender: string;
  password_hash: string;
  otp_hash: string;
  attempts: number;
  expires_at: Date;
  last_sent_at: Date;
  created_at: Date;
  updated_at: Date;
}

export interface PasswordResetOtpRecord {
  id: number;
  user_id: number;
  email: string;
  otp_hash: string;
  attempts: number;
  expires_at: Date;
  last_sent_at: Date;
  is_used: boolean;
  created_at: Date;
  account_status?: 'active' | 'inactive' | 'suspended';
  user_name?: string;
}

export interface InitiateEmailVerificationInput {
  name: string;
  email: string;
}

export interface CompleteVerifiedRegistrationInput {
  name: string;
  email: string;
  verificationToken: string;
  phone: string;
  gender?: 'female' | 'male' | 'prefer_not_to_say' | string;
  password: string;
  confirmPassword: string;
}

export interface RegistrationEmailVerificationRecord {
  id: number;
  email: string;
  name: string;
  otp_hash: string | null;
  attempts: number;
  otp_expires_at: Date | null;
  last_sent_at: Date;
  verification_token_hash: string | null;
  token_expires_at: Date | null;
  token_used_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

declare global {
  namespace Express {
    interface Request {
      user?: SafeUser;
      token?: string;
    }
  }
}
