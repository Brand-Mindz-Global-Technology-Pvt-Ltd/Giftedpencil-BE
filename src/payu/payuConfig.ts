export type PayuEnvironment = 'sandbox' | 'live';

export interface PayuPaymentLinksConfig {
  readonly environment: PayuEnvironment;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly merchantId: string;
  readonly authBaseUrl: string;
  readonly apiBaseUrl: string;
  readonly frontendBaseUrl: string;
}

export interface PayuWebhookConfig {
  readonly clientSecret: string;
  readonly merchantKey?: string;
}

const PAYU_PAYMENT_LINKS_ENDPOINTS: Readonly<
  Record<PayuEnvironment, { authBaseUrl: string; apiBaseUrl: string }>
> = {
  sandbox: {
    authBaseUrl: 'https://uat-accounts.payu.in',
    apiBaseUrl: 'https://uatoneapi.payu.in'
  },
  live: {
    authBaseUrl: 'https://accounts.payu.in',
    apiBaseUrl: 'https://oneapi.payu.in'
  }
} as const;

function createConfigError(message: string, code = 'PAYU_NOT_CONFIGURED'): Error & {
  statusCode: number;
  code: string;
} {
  const err = new Error(message) as Error & { statusCode: number; code: string };
  err.statusCode = 503;
  err.code = code;
  return err;
}

export function resolvePayuEnvironment(rawEnv: string | undefined = process.env.PAYU_ENV): PayuEnvironment {
  const normalized = (rawEnv || '').trim().toLowerCase();
  if (normalized === 'sandbox' || normalized === 'test') {
    return 'sandbox';
  }
  if (normalized === 'live' || normalized === 'production') {
    return 'live';
  }
  throw createConfigError(
    'PayU payment gateway is not configured properly: PAYU_ENV must be set to "sandbox" or "live".'
  );
}

export function assertPayuExecutionAllowed(environment: PayuEnvironment): void {
  if (environment === 'live' && String(process.env.PAYU_LIVE_ENABLED || '').trim().toLowerCase() !== 'true') {
    throw createConfigError(
      'Live PayU payments are disabled in code until explicitly enabled.',
      'PAYU_LIVE_DISABLED'
    );
  }
}

export function resolveFrontendBaseUrl(
  environment: PayuEnvironment,
  requestedOrigin?: string
): string {
  const candidates = (process.env.FRONTEND_URL || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const validCandidates: string[] = [];
  for (const raw of candidates) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'https:' || (environment === 'sandbox' && parsed.protocol === 'http:')) {
        validCandidates.push(parsed.origin);
      }
    } catch {
      // ignore invalid URL
    }
  }

  if (requestedOrigin) {
    try {
      const reqOrigin = new URL(requestedOrigin).origin;
      if (validCandidates.includes(reqOrigin)) {
        return reqOrigin;
      }
    } catch {
      // ignore invalid origin
    }
  }

  if (validCandidates.length > 0) {
    return validCandidates[0];
  }

  throw createConfigError('PayU Payment Links require a valid FRONTEND_URL.');
}

export function getPayuPaymentLinksConfig(requestedFrontendOrigin?: string): PayuPaymentLinksConfig {
  const environment = resolvePayuEnvironment();
  assertPayuExecutionAllowed(environment);

  const clientId = (process.env.PAYU_CLIENT_ID || '').trim();
  const clientSecret = (process.env.PAYU_CLIENT_SECRET || '').trim();
  const merchantId = (process.env.PAYU_MERCHANT_ID || '').trim();

  if (!clientId || !clientSecret || !merchantId) {
    throw createConfigError(
      'PayU Payment Links are not configured on the server (OAuth credentials or merchant ID are missing).'
    );
  }

  const frontendBaseUrl = resolveFrontendBaseUrl(environment, requestedFrontendOrigin);

  return {
    environment,
    clientId,
    clientSecret,
    merchantId,
    frontendBaseUrl,
    ...PAYU_PAYMENT_LINKS_ENDPOINTS[environment]
  };
}

export function getPayuWebhookConfig(): PayuWebhookConfig {
  const clientSecret = (process.env.PAYU_CLIENT_SECRET || '').trim();
  const merchantKey = (process.env.PAYU_MERCHANT_KEY || '').trim() || undefined;

  if (!clientSecret) {
    throw createConfigError('PayU webhook verification is not configured (missing PAYU_CLIENT_SECRET).');
  }

  return { clientSecret, merchantKey };
}
