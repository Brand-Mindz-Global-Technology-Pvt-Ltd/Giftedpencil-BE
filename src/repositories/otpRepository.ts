import crypto from 'crypto';
import { RowDataPacket, ResultSetHeader } from 'mysql2';
import pool from '../config/db';
import {
  User,
  PendingRegistrationRecord,
  PasswordResetOtpRecord,
  RegistrationEmailVerificationRecord
} from '../types/auth';
import { UserRepository } from './userRepository';

export type VerifyPendingOtpResult =
  | { status: 'NOT_FOUND' }
  | { status: 'MAX_ATTEMPTS' }
  | { status: 'EXPIRED' }
  | { status: 'INVALID_OTP'; attempts: number }
  | { status: 'VERIFIED'; user: User };

export type VerifyEmailOnlyOtpResult =
  | { status: 'NOT_FOUND' }
  | { status: 'ALREADY_REGISTERED' }
  | { status: 'MAX_ATTEMPTS' }
  | { status: 'EXPIRED' }
  | { status: 'INVALID_OTP'; attempts: number }
  | { status: 'VERIFIED'; email: string; name: string };

export type VerifyResetOtpResult =
  | { status: 'NOT_FOUND' }
  | { status: 'MAX_ATTEMPTS' }
  | { status: 'ALREADY_USED' }
  | { status: 'INACTIVE_USER' }
  | { status: 'EXPIRED' }
  | { status: 'INVALID_OTP'; attempts: number }
  | { status: 'VERIFIED' };

export class OtpRepository {
  /**
   * Map raw MySQL row to PendingRegistrationRecord
   */
  private static mapRowToPendingRegistration(row: any): PendingRegistrationRecord {
    return {
      id: Number(row.id),
      email: String(row.email),
      phone: String(row.phone),
      name: String(row.name),
      gender: String(row.gender || 'prefer_not_to_say'),
      password_hash: String(row.password_hash),
      otp_hash: String(row.otp_hash),
      attempts: Number(row.attempts || 0),
      expires_at: row.expires_at instanceof Date ? row.expires_at : new Date(row.expires_at),
      last_sent_at: row.last_sent_at instanceof Date ? row.last_sent_at : new Date(row.last_sent_at),
      created_at: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
      updated_at: row.updated_at instanceof Date ? row.updated_at : new Date(row.updated_at)
    };
  }

  /**
   * Map raw MySQL row to PasswordResetOtpRecord
   */
  private static mapRowToPasswordResetOtp(row: any): PasswordResetOtpRecord {
    return {
      id: Number(row.id),
      user_id: Number(row.user_id),
      email: String(row.email),
      otp_hash: String(row.otp_hash),
      attempts: Number(row.attempts || 0),
      expires_at: row.expires_at instanceof Date ? row.expires_at : new Date(row.expires_at),
      last_sent_at: row.last_sent_at instanceof Date ? row.last_sent_at : new Date(row.last_sent_at),
      is_used: Boolean(row.is_used),
      created_at: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
      account_status: row.account_status || undefined,
      user_name: row.user_name || undefined
    };
  }

  private static mapRowToRegistrationEmailVerification(row: any): RegistrationEmailVerificationRecord {
    return {
      id: Number(row.id),
      email: String(row.email),
      name: String(row.name),
      otp_hash: row.otp_hash ? String(row.otp_hash) : null,
      attempts: Number(row.attempts || 0),
      otp_expires_at: row.otp_expires_at
        ? row.otp_expires_at instanceof Date
          ? row.otp_expires_at
          : new Date(row.otp_expires_at)
        : null,
      last_sent_at: row.last_sent_at instanceof Date ? row.last_sent_at : new Date(row.last_sent_at),
      verification_token_hash: row.verification_token_hash ? String(row.verification_token_hash) : null,
      token_expires_at: row.token_expires_at
        ? row.token_expires_at instanceof Date
          ? row.token_expires_at
          : new Date(row.token_expires_at)
        : null,
      token_used_at: row.token_used_at
        ? row.token_used_at instanceof Date
          ? row.token_used_at
          : new Date(row.token_used_at)
        : null,
      created_at: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
      updated_at: row.updated_at instanceof Date ? row.updated_at : new Date(row.updated_at)
    };
  }

  private static createCooldownError(retryAfterSeconds: number): Error {
    const err: any = new Error(
      `Please wait ${retryAfterSeconds} seconds before requesting another verification code.`
    );
    err.statusCode = 429;
    err.code = 'OTP_COOLDOWN_ACTIVE';
    err.retryAfterSeconds = retryAfterSeconds;
    return err;
  }

  /**
   * Shared transactional helper to enforce uniqueness and insert an active local customer row.
   */
  private static async insertVerifiedLocalUserInTx(
    connection: Awaited<ReturnType<typeof pool.getConnection>>,
    data: {
      name: string;
      cleanEmail: string;
      rawPhone: string;
      gender: string;
      password_hash: string;
    }
  ): Promise<number> {
    const rawPhone = data.rawPhone.trim().replace(/[\s-]/g, '');
    const tenDigits = rawPhone.replace(/\+/g, '').slice(-10);

    const [dupEmailRows] = await connection.query<RowDataPacket[]>(
      `SELECT id FROM users WHERE LOWER(email) = LOWER(?) LIMIT 1`,
      [data.cleanEmail]
    );
    if (dupEmailRows.length > 0) {
      const err: any = new Error('An account with this email address already exists.');
      err.statusCode = 409;
      err.code = 'DUPLICATE_EMAIL';
      throw err;
    }

    const [dupPhoneRows] = await connection.query<RowDataPacket[]>(
      `SELECT id FROM users WHERE phone = ? OR phone = ? OR phone LIKE ? LIMIT 1`,
      [rawPhone, tenDigits, `%${tenDigits}`]
    );
    if (dupPhoneRows.length > 0) {
      const err: any = new Error('An account with this phone number already exists.');
      err.statusCode = 409;
      err.code = 'DUPLICATE_PHONE';
      throw err;
    }

    const userUuid = crypto.randomUUID();
    const avatarUrl = `https://api.dicebear.com/7.x/adventurer/svg?seed=${encodeURIComponent(data.name.trim())}`;
    const preferencesJson = JSON.stringify({
      newsletter_subscribed: true,
      sms_updates: true
    });

    const [insertResult] = await connection.query<ResultSetHeader>(
      `INSERT INTO users (
        user_uuid,
        name,
        email,
        phone,
        gender,
        password_hash,
        avatar_url,
        newsletter_subscribed,
        sms_updates,
        preferences,
        account_status,
        auth_provider
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, 'active', 'local')`,
      [
        userUuid,
        data.name.trim(),
        data.cleanEmail,
        tenDigits || rawPhone,
        data.gender || 'prefer_not_to_say',
        data.password_hash,
        avatarUrl,
        preferencesJson
      ]
    );

    return insertResult.insertId;
  }

  private static rethrowDuplicateEntryIfApplicable(error: any): never {
    if (error && (error.code === 'ER_DUP_ENTRY' || error.errno === 1062)) {
      const msg = String(error.message || '');
      const isPhone = msg.includes('phone');
      const err: any = new Error(
        isPhone
          ? 'An account with this phone number already exists.'
          : 'An account with this email address already exists.'
      );
      err.statusCode = 409;
      err.code = isPhone ? 'DUPLICATE_PHONE' : 'DUPLICATE_EMAIL';
      throw err;
    }

    throw error;
  }

  /**
   * Timing-safe comparison of two 64-char SHA-256/HMAC-SHA256 hex digests.
   */
  private static timingSafeHexEqual(expectedHex: string, storedHex: string): boolean {
    if (!storedHex || !/^[a-f0-9]{64}$/i.test(storedHex) || !/^[a-f0-9]{64}$/i.test(expectedHex)) {
      return false;
    }
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    const storedBuf = Buffer.from(storedHex, 'hex');
    if (expectedBuf.length !== storedBuf.length) {
      return false;
    }
    return crypto.timingSafeEqual(expectedBuf, storedBuf);
  }

  /**
   * Find pending registration by normalized email.
   */
  public static async findPendingRegistrationByEmail(
    email: string
  ): Promise<PendingRegistrationRecord | null> {
    const cleanEmail = email.trim().toLowerCase();
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT * FROM pending_registrations WHERE email = ? LIMIT 1`,
      [cleanEmail]
    );

    if (rows.length === 0) {
      return null;
    }

    return this.mapRowToPendingRegistration(rows[0]);
  }

  /**
   * Atomically stage or refresh a pending registration while enforcing the 60s resend cooldown
   * under a row lock so concurrent initiate/resend requests cannot double-send.
   */
  public static async stagePendingRegistrationWithCooldown(data: {
    email: string;
    phone: string;
    name: string;
    gender: string;
    password_hash: string;
    otp_hash: string;
    expires_at: Date;
    last_sent_at: Date;
    cooldownMs: number;
  }): Promise<{
    staged: PendingRegistrationRecord;
    previousSnapshot: PendingRegistrationRecord | null;
  }> {
    const cleanEmail = data.email.trim().toLowerCase();
    const cleanPhone = data.phone.trim().replace(/[\s-]/g, '');
    const cleanName = data.name.trim();
    const gender = data.gender || 'prefer_not_to_say';
    const connection = await pool.getConnection();

    try {
      await connection.beginTransaction();

      const [existingRows] = await connection.query<RowDataPacket[]>(
        `SELECT * FROM pending_registrations WHERE email = ? LIMIT 1 FOR UPDATE`,
        [cleanEmail]
      );

      let previousSnapshot: PendingRegistrationRecord | null = null;
      if (existingRows.length > 0) {
        previousSnapshot = this.mapRowToPendingRegistration(existingRows[0]);
        const elapsedMs = data.last_sent_at.getTime() - previousSnapshot.last_sent_at.getTime();
        if (elapsedMs < data.cooldownMs) {
          const retryAfterSeconds = Math.max(1, Math.ceil((data.cooldownMs - elapsedMs) / 1000));
          const err: any = new Error(
            `Please wait ${retryAfterSeconds} seconds before requesting another verification code.`
          );
          err.statusCode = 429;
          err.code = 'OTP_COOLDOWN_ACTIVE';
          err.retryAfterSeconds = retryAfterSeconds;
          throw err;
        }

        await connection.query<ResultSetHeader>(
          `UPDATE pending_registrations
           SET phone = ?, name = ?, gender = ?, password_hash = ?,
               otp_hash = ?, attempts = 0, expires_at = ?, last_sent_at = ?
           WHERE id = ?`,
          [
            cleanPhone,
            cleanName,
            gender,
            data.password_hash,
            data.otp_hash,
            data.expires_at,
            data.last_sent_at,
            previousSnapshot.id
          ]
        );
      } else {
        await connection.query<ResultSetHeader>(
          `INSERT INTO pending_registrations (
            email, phone, name, gender, password_hash, otp_hash, attempts, expires_at, last_sent_at
          ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
          [
            cleanEmail,
            cleanPhone,
            cleanName,
            gender,
            data.password_hash,
            data.otp_hash,
            data.expires_at,
            data.last_sent_at
          ]
        );
      }

      const [savedRows] = await connection.query<RowDataPacket[]>(
        `SELECT * FROM pending_registrations WHERE email = ? LIMIT 1`,
        [cleanEmail]
      );

      await connection.commit();

      if (savedRows.length === 0) {
        throw new Error('Failed to store pending registration verification record.');
      }

      return {
        staged: this.mapRowToPendingRegistration(savedRows[0]),
        previousSnapshot
      };
    } catch (error: any) {
      await connection.rollback();
      if (error && (error.code === 'ER_DUP_ENTRY' || error.errno === 1062)) {
        const cooldownErr: any = new Error(
          'A verification request is already in progress. Please wait a moment and try again.'
        );
        cooldownErr.statusCode = 429;
        cooldownErr.code = 'OTP_COOLDOWN_ACTIVE';
        cooldownErr.retryAfterSeconds = Math.ceil(data.cooldownMs / 1000);
        throw cooldownErr;
      }
      throw error;
    } finally {
      connection.release();
    }
  }

  /**
   * Atomically update OTP on resend while enforcing 60s cooldown under a row lock.
   * Returns previous snapshot for conditional rollback if SMTP delivery fails.
   */
  public static async rotatePendingRegistrationOtpWithCooldown(data: {
    email: string;
    newOtpHash: string;
    expiresAt: Date;
    lastSentAt: Date;
    cooldownMs: number;
  }): Promise<{
    updated: PendingRegistrationRecord;
    previousSnapshot: PendingRegistrationRecord;
  } | null> {
    const cleanEmail = data.email.trim().toLowerCase();
    const connection = await pool.getConnection();

    try {
      await connection.beginTransaction();

      const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT * FROM pending_registrations WHERE email = ? LIMIT 1 FOR UPDATE`,
        [cleanEmail]
      );

      if (rows.length === 0) {
        await connection.commit();
        return null;
      }

      const previousSnapshot = this.mapRowToPendingRegistration(rows[0]);
      const elapsedMs = data.lastSentAt.getTime() - previousSnapshot.last_sent_at.getTime();
      if (elapsedMs < data.cooldownMs) {
        const retryAfterSeconds = Math.max(1, Math.ceil((data.cooldownMs - elapsedMs) / 1000));
        const err: any = new Error(
          `Please wait ${retryAfterSeconds} seconds before requesting another verification code.`
        );
        err.statusCode = 429;
        err.code = 'OTP_COOLDOWN_ACTIVE';
        err.retryAfterSeconds = retryAfterSeconds;
        throw err;
      }

      await connection.query<ResultSetHeader>(
        `UPDATE pending_registrations
         SET otp_hash = ?, attempts = 0, expires_at = ?, last_sent_at = ?
         WHERE id = ?`,
        [data.newOtpHash, data.expiresAt, data.lastSentAt, previousSnapshot.id]
      );

      const [updatedRows] = await connection.query<RowDataPacket[]>(
        `SELECT * FROM pending_registrations WHERE id = ? LIMIT 1`,
        [previousSnapshot.id]
      );

      await connection.commit();

      return {
        updated: this.mapRowToPendingRegistration(updatedRows[0]),
        previousSnapshot
      };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  /**
   * Conditional compensating delete if first-time registration email fails.
   * Matches otp_hash so a concurrent newer registration is never deleted.
   */
  public static async deletePendingRegistrationIfOtpMatches(
    id: number,
    expectedOtpHash: string
  ): Promise<boolean> {
    const [result] = await pool.query<ResultSetHeader>(
      `DELETE FROM pending_registrations WHERE id = ? AND otp_hash = ?`,
      [id, expectedOtpHash]
    );
    return result.affectedRows > 0;
  }

  /**
   * Conditional compensating restore if SMTP resend fails.
   * Only restores if the row still holds `expectedCurrentOtpHash` and `expectedCurrentLastSentAt`,
   * preventing stale snapshot overwrites over newer concurrent resend requests.
   */
  public static async restorePendingRegistrationIfMatches(data: {
    id: number;
    expectedCurrentOtpHash: string;
    expectedCurrentLastSentAt: Date;
    previous: PendingRegistrationRecord;
  }): Promise<boolean> {
    const [result] = await pool.query<ResultSetHeader>(
      `UPDATE pending_registrations
       SET phone = ?,
           name = ?,
           gender = ?,
           password_hash = ?,
           otp_hash = ?,
           attempts = ?,
           expires_at = ?,
           last_sent_at = ?
       WHERE id = ? AND otp_hash = ? AND last_sent_at = ?`,
      [
        data.previous.phone,
        data.previous.name,
        data.previous.gender,
        data.previous.password_hash,
        data.previous.otp_hash,
        data.previous.attempts,
        data.previous.expires_at,
        data.previous.last_sent_at,
        data.id,
        data.expectedCurrentOtpHash,
        data.expectedCurrentLastSentAt
      ]
    );
    return result.affectedRows > 0;
  }

  /**
   * Atomically verify registration OTP and activate account in one row-locked transaction:
   * - Acquires `FOR UPDATE` lock on `pending_registrations` by normalized email
   * - Strictly enforces max 5 attempts & expiry under lock
   * - Increments attempts atomically on mismatch
   * - Inserts active user in `users` (with `ER_DUP_ENTRY` handling) and deletes staged row on match
   */
  public static async verifyAndConsumePendingRegistration(data: {
    email: string;
    candidateOtpHash: string;
    maxAttempts: number;
  }): Promise<VerifyPendingOtpResult> {
    const cleanEmail = data.email.trim().toLowerCase();
    const connection = await pool.getConnection();
    let insertedUserId: number | null = null;

    try {
      await connection.beginTransaction();

      const [pendingRows] = await connection.query<RowDataPacket[]>(
        `SELECT * FROM pending_registrations WHERE email = ? LIMIT 1 FOR UPDATE`,
        [cleanEmail]
      );

      if (pendingRows.length === 0) {
        await connection.commit();
        return { status: 'NOT_FOUND' };
      }

      const pending = this.mapRowToPendingRegistration(pendingRows[0]);

      if (pending.attempts >= data.maxAttempts) {
        await connection.commit();
        return { status: 'MAX_ATTEMPTS' };
      }

      if (new Date() > pending.expires_at) {
        await connection.commit();
        return { status: 'EXPIRED' };
      }

      const isMatch = this.timingSafeHexEqual(data.candidateOtpHash, pending.otp_hash);
      if (!isMatch) {
        const nextAttempts = pending.attempts + 1;
        await connection.query<ResultSetHeader>(
          `UPDATE pending_registrations SET attempts = attempts + 1 WHERE id = ?`,
          [pending.id]
        );
        await connection.commit();
        return { status: 'INVALID_OTP', attempts: nextAttempts };
      }

      insertedUserId = await this.insertVerifiedLocalUserInTx(connection, {
        name: pending.name,
        cleanEmail,
        rawPhone: pending.phone,
        gender: pending.gender,
        password_hash: pending.password_hash
      });

      await connection.query<ResultSetHeader>(
        `DELETE FROM pending_registrations WHERE id = ?`,
        [pending.id]
      );

      await connection.commit();
    } catch (error: any) {
      await connection.rollback();
      this.rethrowDuplicateEntryIfApplicable(error);
    } finally {
      connection.release();
    }

    if (!insertedUserId) {
      throw new Error('Failed to create verified user account.');
    }

    const createdUser = await UserRepository.findUserById(insertedUserId);
    if (!createdUser) {
      throw new Error('Failed to retrieve newly verified customer account.');
    }
    return { status: 'VERIFIED', user: createdUser };
  }

  /**
   * Atomically enforce 60s cooldown under lock and insert a new password-reset OTP row
   * WITHOUT invalidating previous OTPs yet (prior valid OTPs are invalidated only after SMTP succeeds).
   */
  public static async createPendingResetOtpWithCooldown(data: {
    userId: number | string;
    email: string;
    otp_hash: string;
    expires_at: Date;
    last_sent_at: Date;
    cooldownMs: number;
  }): Promise<number> {
    const numId =
      typeof data.userId === 'number'
        ? data.userId
        : Number(String(data.userId).replace(/\D/g, ''));
    if (!numId || isNaN(numId) || numId <= 0) {
      throw new Error('Invalid user ID for password reset OTP creation.');
    }

    const cleanEmail = data.email.trim().toLowerCase();
    const connection = await pool.getConnection();

    try {
      await connection.beginTransaction();

      const [latestRows] = await connection.query<RowDataPacket[]>(
        `SELECT id, last_sent_at FROM password_reset_otps
         WHERE user_id = ?
         ORDER BY id DESC
         LIMIT 1
         FOR UPDATE`,
        [numId]
      );

      if (latestRows.length > 0) {
        const lastSent =
          latestRows[0].last_sent_at instanceof Date
            ? latestRows[0].last_sent_at
            : new Date(latestRows[0].last_sent_at);
        const elapsedMs = data.last_sent_at.getTime() - lastSent.getTime();
        if (elapsedMs < data.cooldownMs) {
          const retryAfterSeconds = Math.max(1, Math.ceil((data.cooldownMs - elapsedMs) / 1000));
          const err: any = new Error(
            `Please wait ${retryAfterSeconds} seconds before requesting another verification code.`
          );
          err.statusCode = 429;
          err.code = 'OTP_COOLDOWN_ACTIVE';
          err.retryAfterSeconds = retryAfterSeconds;
          throw err;
        }
      }

      const [result] = await connection.query<ResultSetHeader>(
        `INSERT INTO password_reset_otps (
          user_id, email, otp_hash, attempts, expires_at, last_sent_at, is_used
        ) VALUES (?, ?, ?, 0, ?, ?, 0)`,
        [numId, cleanEmail, data.otp_hash, data.expires_at, data.last_sent_at]
      );

      await connection.commit();
      return result.insertId;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  /**
   * Invalidate older unused reset OTPs for this user strictly older than `deliveredOtpId`
   * after SMTP delivery succeeds.
   */
  public static async invalidateOlderResetOtps(
    userId: number | string,
    deliveredOtpId: number
  ): Promise<void> {
    const numId =
      typeof userId === 'number' ? userId : Number(String(userId).replace(/\D/g, ''));
    if (!numId || isNaN(numId) || numId <= 0) return;

    await pool.query<ResultSetHeader>(
      `UPDATE password_reset_otps
       SET is_used = 1
       WHERE user_id = ? AND id < ? AND is_used = 0`,
      [numId, deliveredOtpId]
    );
  }

  /**
   * Compensating delete of an undelivered reset OTP row if SMTP delivery fails,
   * preserving previous valid OTPs and avoiding a false 60s cooldown lockout.
   */
  public static async deleteResetOtpByIdIfUnused(otpId: number): Promise<boolean> {
    const [result] = await pool.query<ResultSetHeader>(
      `DELETE FROM password_reset_otps WHERE id = ? AND is_used = 0`,
      [otpId]
    );
    return result.affectedRows > 0;
  }

  /**
   * Atomically verify the latest forgot-password OTP inside a row-locked transaction:
   * - Acquires `FOR UPDATE` lock on latest `password_reset_otps` row for the email
   * - Enforces max 5 incorrect attempts, used state, active user status, and 5m expiry
   * - Increments attempts atomically on mismatch (locking at 5)
   * - Marks OTP used and writes single-use reset token into `password_reset_tokens` on match
   */
  public static async verifyAndConsumeResetOtp(data: {
    email: string;
    candidateOtpHash: string;
    maxAttempts: number;
    resetTokenHash: string;
    resetTokenExpiresAt: Date;
  }): Promise<VerifyResetOtpResult> {
    const cleanEmail = data.email.trim().toLowerCase();
    const connection = await pool.getConnection();

    try {
      await connection.beginTransaction();

      const [otpRows] = await connection.query<RowDataPacket[]>(
        `SELECT id, user_id, email, otp_hash, attempts, expires_at, last_sent_at, is_used, created_at
         FROM password_reset_otps
         WHERE email = ?
         ORDER BY id DESC
         LIMIT 1
         FOR UPDATE`,
        [cleanEmail]
      );

      if (otpRows.length === 0) {
        await connection.commit();
        return { status: 'NOT_FOUND' };
      }

      const otpRow = this.mapRowToPasswordResetOtp(otpRows[0]);

      if (otpRow.attempts >= data.maxAttempts) {
        await connection.commit();
        return { status: 'MAX_ATTEMPTS' };
      }

      if (otpRow.is_used) {
        await connection.commit();
        return { status: 'ALREADY_USED' };
      }

      const [userRows] = await connection.query<RowDataPacket[]>(
        `SELECT account_status FROM users WHERE id = ? LIMIT 1`,
        [otpRow.user_id]
      );
      if (
        userRows.length === 0 ||
        (userRows[0].account_status && userRows[0].account_status !== 'active')
      ) {
        await connection.commit();
        return { status: 'INACTIVE_USER' };
      }

      if (new Date() > otpRow.expires_at) {
        await connection.commit();
        return { status: 'EXPIRED' };
      }

      const isMatch = this.timingSafeHexEqual(data.candidateOtpHash, otpRow.otp_hash);
      if (!isMatch) {
        const nextAttempts = otpRow.attempts + 1;
        await connection.query<ResultSetHeader>(
          `UPDATE password_reset_otps
           SET attempts = attempts + 1,
               is_used = CASE WHEN attempts + 1 >= ? THEN 1 ELSE is_used END
           WHERE id = ?`,
          [data.maxAttempts, otpRow.id]
        );
        await connection.commit();
        return { status: 'INVALID_OTP', attempts: nextAttempts };
      }

      await connection.query<ResultSetHeader>(
        `UPDATE password_reset_otps SET is_used = 1 WHERE id = ?`,
        [otpRow.id]
      );

      await connection.query<ResultSetHeader>(
        `UPDATE password_reset_tokens SET is_used = 1 WHERE user_id = ? AND is_used = 0`,
        [otpRow.user_id]
      );

      await connection.query<ResultSetHeader>(
        `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at, is_used)
         VALUES (?, ?, ?, 0)`,
        [otpRow.user_id, data.resetTokenHash, data.resetTokenExpiresAt]
      );

      await connection.commit();
      return { status: 'VERIFIED' };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  /**
   * Step 1A: Atomically stage or refresh an email-only registration OTP under row lock
   * while enforcing the 60s resend cooldown. Clears any prior unconsumed verification token.
   */
  public static async stageEmailVerificationWithCooldown(data: {
    email: string;
    name: string;
    otp_hash: string;
    otp_expires_at: Date;
    last_sent_at: Date;
    cooldownMs: number;
  }): Promise<{
    staged: RegistrationEmailVerificationRecord;
    previousSnapshot: RegistrationEmailVerificationRecord | null;
  }> {
    const cleanEmail = data.email.trim().toLowerCase();
    const cleanName = data.name.trim();
    const connection = await pool.getConnection();

    try {
      await connection.beginTransaction();

      const [existingRows] = await connection.query<RowDataPacket[]>(
        `SELECT * FROM registration_email_verifications WHERE email = ? LIMIT 1 FOR UPDATE`,
        [cleanEmail]
      );

      let previousSnapshot: RegistrationEmailVerificationRecord | null = null;
      if (existingRows.length > 0) {
        previousSnapshot = this.mapRowToRegistrationEmailVerification(existingRows[0]);
        const elapsedMs = data.last_sent_at.getTime() - previousSnapshot.last_sent_at.getTime();
        if (elapsedMs < data.cooldownMs) {
          const retryAfterSeconds = Math.max(1, Math.ceil((data.cooldownMs - elapsedMs) / 1000));
          throw this.createCooldownError(retryAfterSeconds);
        }

        await connection.query<ResultSetHeader>(
          `UPDATE registration_email_verifications
           SET name = ?,
               otp_hash = ?,
               attempts = 0,
               otp_expires_at = ?,
               last_sent_at = ?,
               verification_token_hash = NULL,
               token_expires_at = NULL,
               token_used_at = NULL
           WHERE id = ?`,
          [cleanName, data.otp_hash, data.otp_expires_at, data.last_sent_at, previousSnapshot.id]
        );
      } else {
        await connection.query<ResultSetHeader>(
          `INSERT INTO registration_email_verifications (
            email, name, otp_hash, attempts, otp_expires_at, last_sent_at
          ) VALUES (?, ?, ?, 0, ?, ?)`,
          [cleanEmail, cleanName, data.otp_hash, data.otp_expires_at, data.last_sent_at]
        );
      }

      const [savedRows] = await connection.query<RowDataPacket[]>(
        `SELECT * FROM registration_email_verifications WHERE email = ? LIMIT 1`,
        [cleanEmail]
      );

      await connection.commit();

      if (savedRows.length === 0) {
        throw new Error('Failed to store email verification record.');
      }

      return {
        staged: this.mapRowToRegistrationEmailVerification(savedRows[0]),
        previousSnapshot
      };
    } catch (error: any) {
      await connection.rollback();
      if (error && (error.code === 'ER_DUP_ENTRY' || error.errno === 1062)) {
        throw this.createCooldownError(Math.ceil(data.cooldownMs / 1000));
      }
      throw error;
    } finally {
      connection.release();
    }
  }

  /**
   * Step 1B: Atomically rotate email-verification OTP on resend after enforcing 60s cooldown.
   */
  public static async rotateEmailVerificationOtpWithCooldown(data: {
    email: string;
    newOtpHash: string;
    otpExpiresAt: Date;
    lastSentAt: Date;
    cooldownMs: number;
  }): Promise<{
    updated: RegistrationEmailVerificationRecord;
    previousSnapshot: RegistrationEmailVerificationRecord;
  } | null> {
    const cleanEmail = data.email.trim().toLowerCase();
    const connection = await pool.getConnection();

    try {
      await connection.beginTransaction();

      const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT * FROM registration_email_verifications WHERE email = ? LIMIT 1 FOR UPDATE`,
        [cleanEmail]
      );

      if (rows.length === 0) {
        await connection.commit();
        return null;
      }

      const previousSnapshot = this.mapRowToRegistrationEmailVerification(rows[0]);
      if (!previousSnapshot.otp_hash) {
        await connection.commit();
        return null;
      }

      const elapsedMs = data.lastSentAt.getTime() - previousSnapshot.last_sent_at.getTime();
      if (elapsedMs < data.cooldownMs) {
        const retryAfterSeconds = Math.max(1, Math.ceil((data.cooldownMs - elapsedMs) / 1000));
        throw this.createCooldownError(retryAfterSeconds);
      }

      await connection.query<ResultSetHeader>(
        `UPDATE registration_email_verifications
         SET otp_hash = ?, attempts = 0, otp_expires_at = ?, last_sent_at = ?
         WHERE id = ?`,
        [data.newOtpHash, data.otpExpiresAt, data.lastSentAt, previousSnapshot.id]
      );

      const [updatedRows] = await connection.query<RowDataPacket[]>(
        `SELECT * FROM registration_email_verifications WHERE id = ? LIMIT 1`,
        [previousSnapshot.id]
      );

      await connection.commit();

      return {
        updated: this.mapRowToRegistrationEmailVerification(updatedRows[0]),
        previousSnapshot
      };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  public static async deleteEmailVerificationIfOtpMatches(
    id: number,
    expectedOtpHash: string
  ): Promise<boolean> {
    const [result] = await pool.query<ResultSetHeader>(
      `DELETE FROM registration_email_verifications WHERE id = ? AND otp_hash = ?`,
      [id, expectedOtpHash]
    );
    return result.affectedRows > 0;
  }

  public static async restoreEmailVerificationIfMatches(data: {
    id: number;
    expectedCurrentOtpHash: string;
    expectedCurrentLastSentAt: Date;
    previous: RegistrationEmailVerificationRecord;
  }): Promise<boolean> {
    const [result] = await pool.query<ResultSetHeader>(
      `UPDATE registration_email_verifications
       SET name = ?,
           otp_hash = ?,
           attempts = ?,
           otp_expires_at = ?,
           last_sent_at = ?,
           verification_token_hash = ?,
           token_expires_at = ?,
           token_used_at = ?
       WHERE id = ? AND otp_hash = ? AND last_sent_at = ?`,
      [
        data.previous.name,
        data.previous.otp_hash,
        data.previous.attempts,
        data.previous.otp_expires_at,
        data.previous.last_sent_at,
        data.previous.verification_token_hash,
        data.previous.token_expires_at,
        data.previous.token_used_at,
        data.id,
        data.expectedCurrentOtpHash,
        data.expectedCurrentLastSentAt
      ]
    );
    return result.affectedRows > 0;
  }

  /**
   * Step 1C: Atomically verify email-only OTP under row lock, consume OTP, and store
   * a short-lived hashed verification token bound to this email and name. Does NOT create a user.
   */
  public static async verifyEmailVerificationOtp(data: {
    email: string;
    candidateOtpHash: string;
    maxAttempts: number;
    verificationTokenHash: string;
    tokenExpiresAt: Date;
  }): Promise<VerifyEmailOnlyOtpResult> {
    const cleanEmail = data.email.trim().toLowerCase();
    const connection = await pool.getConnection();

    try {
      await connection.beginTransaction();

      const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT * FROM registration_email_verifications WHERE email = ? LIMIT 1 FOR UPDATE`,
        [cleanEmail]
      );

      if (rows.length === 0) {
        await connection.commit();
        return { status: 'NOT_FOUND' };
      }

      const record = this.mapRowToRegistrationEmailVerification(rows[0]);
      if (!record.otp_hash || !record.otp_expires_at) {
        await connection.commit();
        return { status: 'NOT_FOUND' };
      }

      const [dupUserRows] = await connection.query<RowDataPacket[]>(
        `SELECT id FROM users WHERE LOWER(email) = LOWER(?) LIMIT 1`,
        [cleanEmail]
      );
      if (dupUserRows.length > 0) {
        await connection.commit();
        return { status: 'ALREADY_REGISTERED' };
      }

      if (record.attempts >= data.maxAttempts) {
        await connection.commit();
        return { status: 'MAX_ATTEMPTS' };
      }

      if (new Date() > record.otp_expires_at) {
        await connection.commit();
        return { status: 'EXPIRED' };
      }

      const isMatch = this.timingSafeHexEqual(data.candidateOtpHash, record.otp_hash);
      if (!isMatch) {
        const nextAttempts = record.attempts + 1;
        await connection.query<ResultSetHeader>(
          `UPDATE registration_email_verifications SET attempts = attempts + 1 WHERE id = ?`,
          [record.id]
        );
        await connection.commit();
        return { status: 'INVALID_OTP', attempts: nextAttempts };
      }

      await connection.query<ResultSetHeader>(
        `UPDATE registration_email_verifications
         SET otp_hash = NULL,
             attempts = 0,
             otp_expires_at = NULL,
             verification_token_hash = ?,
             token_expires_at = ?,
             token_used_at = NULL
         WHERE id = ?`,
        [data.verificationTokenHash, data.tokenExpiresAt, record.id]
      );

      await connection.commit();
      return {
        status: 'VERIFIED',
        email: record.email,
        name: record.name
      };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  /**
   * Step 2D: Atomically complete verified registration inside one row-locked transaction:
   * locks verification token row, validates token state/expiry/email/name, checks user uniqueness,
   * inserts active customer into `users`, and consumes the verification token.
   */
  public static async completeVerifiedRegistration(data: {
    name: string;
    email: string;
    verificationTokenHash: string;
    phone: string;
    gender: string;
    password_hash: string;
  }): Promise<User> {
    const cleanEmail = data.email.trim().toLowerCase();
    const cleanName = data.name.trim();
    const connection = await pool.getConnection();
    let insertedUserId: number | null = null;

    try {
      await connection.beginTransaction();

      const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT * FROM registration_email_verifications
         WHERE verification_token_hash = ?
         LIMIT 1
         FOR UPDATE`,
        [data.verificationTokenHash]
      );

      if (rows.length === 0) {
        const err: any = new Error('Invalid or missing email verification token. Please verify your email again.');
        err.statusCode = 400;
        err.code = 'INVALID_VERIFICATION_TOKEN';
        throw err;
      }

      const record = this.mapRowToRegistrationEmailVerification(rows[0]);

      if (record.token_used_at) {
        const err: any = new Error('This email verification token has already been used. Please verify your email again.');
        err.statusCode = 400;
        err.code = 'VERIFICATION_TOKEN_USED';
        throw err;
      }

      if (!record.token_expires_at || new Date() > record.token_expires_at) {
        const err: any = new Error('Your email verification session has expired. Please verify your email again.');
        err.statusCode = 400;
        err.code = 'VERIFICATION_TOKEN_EXPIRED';
        throw err;
      }

      if (record.email.trim().toLowerCase() !== cleanEmail) {
        const err: any = new Error('Submitted email does not match the verified email address.');
        err.statusCode = 400;
        err.code = 'VERIFICATION_EMAIL_MISMATCH';
        err.field = 'email';
        throw err;
      }

      if (record.name.trim() !== cleanName) {
        const err: any = new Error('Submitted name does not match the verified registration name.');
        err.statusCode = 400;
        err.code = 'VERIFICATION_NAME_MISMATCH';
        err.field = 'name';
        throw err;
      }

      insertedUserId = await this.insertVerifiedLocalUserInTx(connection, {
        name: cleanName,
        cleanEmail,
        rawPhone: data.phone,
        gender: data.gender,
        password_hash: data.password_hash
      });

      await connection.query<ResultSetHeader>(
        `UPDATE registration_email_verifications
         SET token_used_at = ?
         WHERE id = ? AND token_used_at IS NULL`,
        [new Date(), record.id]
      );

      await connection.commit();
    } catch (error: any) {
      await connection.rollback();
      this.rethrowDuplicateEntryIfApplicable(error);
    } finally {
      connection.release();
    }

    if (!insertedUserId) {
      throw new Error('Failed to create customer account.');
    }

    const createdUser = await UserRepository.findUserById(insertedUserId);
    if (!createdUser) {
      throw new Error('Failed to retrieve newly registered customer account.');
    }

    return createdUser;
  }
}
