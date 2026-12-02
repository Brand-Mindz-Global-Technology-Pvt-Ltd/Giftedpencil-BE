import crypto from 'crypto';
import dotenv from 'dotenv';

dotenv.config();

const INSECURE_PLACEHOLDER_SECRETS = new Set([
  'the-gifted-pencil-dev-secret-key-2026',
  'the-gifted-pencil-admin-secret-2026',
  'secret',
  'changeme',
  'dev-secret'
]);

// Ephemeral per-process random secrets for non-production local runs only.
// Never reused across restarts and never permitted when NODE_ENV === 'production'.
const EPHEMERAL_DEV_JWT_SECRET = crypto.randomBytes(32).toString('hex');
const EPHEMERAL_DEV_ADMIN_JWT_SECRET = crypto.randomBytes(32).toString('hex');

let warnedJwtFallback = false;
let warnedAdminJwtFallback = false;

export function isProductionEnv(): boolean {
  return (process.env.NODE_ENV || '').trim().toLowerCase() === 'production';
}

function isUsableSecret(value: string | undefined): value is string {
  const trimmed = (value || '').trim();
  return trimmed.length >= 16 && !INSECURE_PLACEHOLDER_SECRETS.has(trimmed);
}

/**
 * Resolve customer JWT signing secret.
 * Production fails closed if JWT_SECRET is missing or weak.
 */
export function getJwtSecret(): string {
  const envSecret = (process.env.JWT_SECRET || '').trim();

  if (isProductionEnv()) {
    if (!isUsableSecret(envSecret)) {
      throw new Error(
        'Server security configuration error: strong JWT_SECRET (>= 16 chars) is required in production.'
      );
    }
    return envSecret;
  }

  if (envSecret && !INSECURE_PLACEHOLDER_SECRETS.has(envSecret)) {
    return envSecret;
  }

  if (!warnedJwtFallback) {
    warnedJwtFallback = true;
    console.warn(
      '[Security Warning]: JWT_SECRET is missing or insecure in non-production mode; using ephemeral per-process dev secret.'
    );
  }
  return EPHEMERAL_DEV_JWT_SECRET;
}

/**
 * Resolve admin JWT signing secret.
 * Production fails closed if ADMIN_JWT_SECRET is missing or weak.
 */
export function getAdminJwtSecret(): string {
  const envAdminSecret = (process.env.ADMIN_JWT_SECRET || '').trim();

  if (isProductionEnv()) {
    if (!isUsableSecret(envAdminSecret)) {
      throw new Error(
        'Server security configuration error: strong ADMIN_JWT_SECRET (>= 16 chars) is required in production.'
      );
    }
    return envAdminSecret;
  }

  if (envAdminSecret && !INSECURE_PLACEHOLDER_SECRETS.has(envAdminSecret)) {
    return envAdminSecret;
  }

  const envCustomerSecret = (process.env.JWT_SECRET || '').trim();
  if (envCustomerSecret && !INSECURE_PLACEHOLDER_SECRETS.has(envCustomerSecret)) {
    return envCustomerSecret;
  }

  if (!warnedAdminJwtFallback) {
    warnedAdminJwtFallback = true;
    console.warn(
      '[Security Warning]: ADMIN_JWT_SECRET is missing or insecure in non-production mode; using ephemeral per-process dev secret.'
    );
  }
  return EPHEMERAL_DEV_ADMIN_JWT_SECRET;
}

/**
 * Validate critical security environment variables on startup.
 * In production, fails closed if any required secret is missing.
 */
export function validateSecurityConfig(): void {
  if (isProductionEnv()) {
    getJwtSecret();
    getAdminJwtSecret();

    const otpSecret = (process.env.OTP_HMAC_SECRET || '').trim();
    if (!isUsableSecret(otpSecret)) {
      throw new Error(
        'Server security configuration error: strong OTP_HMAC_SECRET (>= 16 chars) is required in production.'
      );
    }
    return;
  }

  const missing: string[] = [];
  if (!(process.env.NODE_ENV || '').trim()) missing.push('NODE_ENV');
  if (!(process.env.JWT_SECRET || '').trim()) missing.push('JWT_SECRET');
  if (!(process.env.ADMIN_JWT_SECRET || '').trim()) missing.push('ADMIN_JWT_SECRET');
  if (!(process.env.OTP_HMAC_SECRET || '').trim()) missing.push('OTP_HMAC_SECRET');

  if (missing.length > 0) {
    console.warn(
      `[Security Warning]: Running in non-production mode with missing env variables: ${missing.join(', ')}`
    );
  }
}
