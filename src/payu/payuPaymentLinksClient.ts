import crypto from 'crypto';
import https from 'https';
import { getPayuPaymentLinksConfig, PayuPaymentLinksConfig } from './payuConfig';

const TOKEN_SCOPES = [
  'create_payment_links',
  'update_payment_links',
  'read_payment_links'
] as const;
const TOKEN_REFRESH_SKEW_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 1_048_576;
export const MAX_PAYU_INVOICE_NUMBER_LENGTH = 25;

const PAYU_SUCCESS_STATUSES = new Set(['success', 'captured', 'paid', 'settled']);
const PAYU_REFUND_STATUSES = new Set(['refund', 'refunded', 'auto_refund', 'chargeback']);
const PAYU_TERMINAL_FAILURE_STATUSES = new Set([
  'failure',
  'failed',
  'bounced',
  'dropped',
  'rejected',
  'declined',
  'usercancelled'
]);

interface PayuOAuthTokenResponse {
  access_token?: unknown;
  token_type?: unknown;
  expires_in?: unknown;
  scope?: unknown;
}

export interface PayuPaymentLinkRequest {
  subAmount: number;
  description: string;
  source: 'API';
  invoiceNumber: string;
  currency: 'INR';
  tax: 0;
  shippingCharge: 0;
  discount: 0;
  adjustment: 0;
  maxPaymentsAllowed: 1;
  isAmountFilledByCustomer: false;
  isPartialPaymentAllowed: false;
  viaEmail: false;
  viaSms: false;
  viaWhatsapp: false;
  successURL: string;
  failureURL: string;
  customer: {
    name: string;
    email: string;
    phone: string;
  };
}

export interface PayuPaymentLinkResult {
  invoiceNumber: string;
  paymentLink: string;
  totalAmount: number;
}

export interface PayuLinkTransaction {
  amount?: number | string;
  settledAmount?: number | string;
  status?: string;
  transactionId?: string;
  txnid?: string;
  mihpayid?: string;
  mode?: string;
  [key: string]: unknown;
}

export type PayuLinkTransactionOutcome =
  | {
      status: 'SUCCESS' | 'FAILED' | 'CANCELLED' | 'REFUNDED';
      transactionId: string;
      mode?: string;
      message: string;
    }
  | {
      status: 'PENDING';
      message: string;
    };

interface CachedToken {
  accessToken: string;
  refreshAtMs: number;
  configKey: string;
}

interface HttpsResult {
  statusCode: number;
  body: string;
}

let cachedToken: CachedToken | null = null;
let tokenRequestInFlight: { configKey: string; promise: Promise<string> } | null = null;
let tokenRequestGeneration = 0;

function getTokenConfigKey(config: PayuPaymentLinksConfig): string {
  return `${config.authBaseUrl}\u0000${config.clientId}`;
}

function invalidateCachedToken(configKey: string, failedToken?: string): void {
  if (
    cachedToken &&
    cachedToken.configKey === configKey &&
    (!failedToken || cachedToken.accessToken === failedToken)
  ) {
    cachedToken = null;
    tokenRequestGeneration++;
  }
}

export function resetPayuTokenCacheForTests(): void {
  cachedToken = null;
  tokenRequestInFlight = null;
  tokenRequestGeneration++;
}

function createClientError(
  message: string,
  code: string,
  statusCode = 502,
  extra?: { payuHttpStatus?: number; payuErrorCode?: string; payuMessage?: string }
): Error & {
  code: string;
  statusCode: number;
  payuHttpStatus?: number;
  payuErrorCode?: string;
  payuMessage?: string;
} {
  const error = new Error(message) as Error & {
    code: string;
    statusCode: number;
    payuHttpStatus?: number;
    payuErrorCode?: string;
    payuMessage?: string;
  };
  error.code = code;
  error.statusCode = statusCode;
  if (extra?.payuHttpStatus !== undefined) error.payuHttpStatus = extra.payuHttpStatus;
  if (extra?.payuErrorCode !== undefined) error.payuErrorCode = extra.payuErrorCode;
  if (extra?.payuMessage !== undefined) error.payuMessage = extra.payuMessage;
  return error;
}

export function formatPayuInvoiceNumber(rawInvoiceNumber: string): string {
  const trimmed = String(rawInvoiceNumber || '').trim();
  if (!trimmed) {
    throw createClientError('PayU Payment Link invoice number is required.', 'PAYU_INVALID_INVOICE_NUMBER', 400);
  }
  if (/^[A-Za-z0-9]+$/.test(trimmed) && trimmed.length <= MAX_PAYU_INVOICE_NUMBER_LENGTH) {
    return trimmed;
  }
  const stripped = trimmed.replace(/[^A-Za-z0-9]/g, '');
  if (!stripped) {
    throw createClientError(
      'PayU Payment Link invoice number must contain alphanumeric characters.',
      'PAYU_INVALID_INVOICE_NUMBER',
      400
    );
  }
  const suffix = crypto.createHash('sha256').update(trimmed, 'utf8').digest('hex').slice(0, 6).toUpperCase();
  const prefixMaxLen = MAX_PAYU_INVOICE_NUMBER_LENGTH - suffix.length;
  return `${stripped.slice(0, prefixMaxLen)}${suffix}`;
}

function requestHttps(
  url: URL,
  method: 'GET' | 'POST',
  headers: Record<string, string>,
  body?: string
): Promise<HttpsResult> {
  if (url.protocol !== 'https:') {
    return Promise.reject(createClientError('PayU API URL must use HTTPS.', 'PAYU_INVALID_API_URL', 503));
  }

  return new Promise<HttpsResult>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let responseBytes = 0;
    let settled = false;
    const rejectOnce = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    const request = https.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port ? Number(url.port) : 443,
        path: `${url.pathname}${url.search}`,
        method,
        headers
      },
      (response) => {
        response.on('data', (chunk: Buffer | string) => {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          responseBytes += buffer.length;
          if (responseBytes > MAX_RESPONSE_BYTES) {
            response.destroy();
            request.destroy();
            rejectOnce(createClientError('PayU API response exceeded the size limit.', 'PAYU_RESPONSE_TOO_LARGE'));
            return;
          }
          chunks.push(buffer);
        });

        response.on('end', () => {
          if (settled) return;
          settled = true;
          resolve({
            statusCode: response.statusCode || 0,
            body: Buffer.concat(chunks).toString('utf8')
          });
        });
      }
    );

    request.setTimeout(REQUEST_TIMEOUT_MS, () => {
      request.destroy();
      rejectOnce(createClientError('PayU API request timed out.', 'PAYU_API_TIMEOUT', 504));
    });
    request.on('error', () => {
      rejectOnce(createClientError('Unable to reach PayU API over HTTPS.', 'PAYU_API_NETWORK_ERROR'));
    });

    if (body !== undefined) request.write(body, 'utf8');
    request.end();
  });
}

function extractSafePayuErrorDetails(body: string): {
  summary: string;
  payuErrorCode?: string;
  payuMessage?: string;
} {
  const trimmed = body.trim();
  if (!trimmed) return { summary: '' };
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const parts: string[] = [];
    let payuErrorCode: string | undefined;
    let payuMessage: string | undefined;

    if (typeof parsed.errorCode === 'string' && parsed.errorCode.trim()) {
      payuErrorCode = parsed.errorCode.trim();
      parts.push(`errorCode=${payuErrorCode}`);
    } else if (typeof parsed.errorCode === 'number' && Number.isFinite(parsed.errorCode)) {
      payuErrorCode = String(parsed.errorCode);
      parts.push(`errorCode=${payuErrorCode}`);
    }

    if (typeof parsed.message === 'string' && parsed.message.trim()) {
      payuMessage = parsed.message.trim().slice(0, 160);
      parts.push(`message=${payuMessage}`);
    } else if (typeof parsed.error_description === 'string' && parsed.error_description.trim()) {
      payuMessage = parsed.error_description.trim().slice(0, 160);
      parts.push(`error=${payuMessage}`);
    } else if (typeof parsed.error === 'string' && parsed.error.trim()) {
      payuMessage = parsed.error.trim().slice(0, 160);
      parts.push(`error=${payuMessage}`);
    }

    return { summary: parts.join(', '), payuErrorCode, payuMessage };
  } catch {
    return { summary: '' };
  }
}

function parseJsonResponse<T>(body: string, code: string): T {
  try {
    return JSON.parse(body) as T;
  } catch {
    throw createClientError('PayU API returned an invalid JSON response.', code);
  }
}

function isExpiredOrInvalidToken401(
  statusCode: number,
  body: string,
  details: { payuErrorCode?: string; payuMessage?: string }
): boolean {
  if (statusCode !== 401) return false;
  const combined = [details.payuErrorCode, details.payuMessage, body]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  if (!combined.trim()) return true;
  return (
    combined.includes('token') ||
    combined.includes('expired') ||
    combined.includes('invalid_token') ||
    combined.includes('unauthorized') ||
    combined.includes('bearer') ||
    combined.includes('oauth') ||
    combined.includes('jwt')
  );
}

async function getAccessToken(config: PayuPaymentLinksConfig): Promise<string> {
  const configKey = getTokenConfigKey(config);
  if (cachedToken?.configKey === configKey && Date.now() < cachedToken.refreshAtMs) {
    return cachedToken.accessToken;
  }
  if (tokenRequestInFlight?.configKey === configKey) {
    return tokenRequestInFlight.promise;
  }

  const generation = ++tokenRequestGeneration;
  const requestPromise = (async () => {
    const form = new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      grant_type: 'client_credentials',
      scope: TOKEN_SCOPES.join(' ')
    }).toString();
    const url = new URL('/oauth/token', config.authBaseUrl);
    const response = await requestHttps(
      url,
      'POST',
      {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': String(Buffer.byteLength(form, 'utf8')),
        Accept: 'application/json'
      },
      form
    );

    if (response.statusCode < 200 || response.statusCode >= 300) {
      const { summary, payuErrorCode, payuMessage } = extractSafePayuErrorDetails(response.body);
      console.error(
        `[PayU OAuth] Upstream HTTP ${response.statusCode} on POST /oauth/token` +
          (summary ? ` (${summary})` : '')
      );
      throw createClientError(
        summary ? `PayU OAuth token request failed (${summary}).` : 'PayU OAuth token request failed.',
        'PAYU_OAUTH_HTTP_ERROR',
        503,
        { payuHttpStatus: response.statusCode, payuErrorCode, payuMessage }
      );
    }

    const token = parseJsonResponse<PayuOAuthTokenResponse>(response.body, 'PAYU_OAUTH_INVALID_RESPONSE');
    const accessToken = typeof token.access_token === 'string' ? token.access_token.trim() : '';
    const tokenType = typeof token.token_type === 'string' ? token.token_type.trim() : '';
    const scope = typeof token.scope === 'string' ? token.scope.split(/\s+/).filter(Boolean) : [];
    const expiresIn = Number(token.expires_in);

    if (
      !accessToken ||
      tokenType.toLowerCase() !== 'bearer' ||
      !TOKEN_SCOPES.every((requiredScope) => scope.includes(requiredScope)) ||
      !Number.isFinite(expiresIn) ||
      expiresIn <= 0
    ) {
      throw createClientError(
        'PayU OAuth response is missing required token fields or scopes.',
        'PAYU_OAUTH_INVALID_RESPONSE',
        503
      );
    }

    const nowMs = Date.now();
    const skewMs = Math.min(TOKEN_REFRESH_SKEW_MS, Math.floor(expiresIn * 100));
    const refreshAtMs = nowMs + expiresIn * 1000 - skewMs;

    if (generation === tokenRequestGeneration) {
      cachedToken = { accessToken, refreshAtMs, configKey };
    }
    return accessToken;
  })();

  tokenRequestInFlight = { configKey, promise: requestPromise };
  try {
    return await requestPromise;
  } finally {
    if (tokenRequestInFlight?.promise === requestPromise) {
      tokenRequestInFlight = null;
    }
  }
}

async function requestJson<T>(
  config: PayuPaymentLinksConfig,
  path: string,
  method: 'GET' | 'POST',
  body?: Record<string, unknown>
): Promise<T> {
  const serializedBody = body === undefined ? undefined : JSON.stringify(body);
  const url = new URL(path, config.apiBaseUrl);
  const configKey = getTokenConfigKey(config);

  for (let attempt = 0; attempt < 2; attempt++) {
    const accessToken = await getAccessToken(config);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      merchantId: config.merchantId,
      Accept: 'application/json'
    };
    if (serializedBody !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(serializedBody, 'utf8'));
    }

    const response = await requestHttps(url, method, headers, serializedBody);
    if (response.statusCode >= 200 && response.statusCode < 300) {
      return parseJsonResponse<T>(response.body, 'PAYU_API_INVALID_RESPONSE');
    }

    const { summary, payuErrorCode, payuMessage } = extractSafePayuErrorDetails(response.body);
    if (
      attempt === 0 &&
      isExpiredOrInvalidToken401(response.statusCode, response.body, { payuErrorCode, payuMessage })
    ) {
      console.error(
        `[PayU PaymentLinks] Upstream HTTP 401 on ${method} ${url.pathname}; invalidating cached token and retrying once` +
          (summary ? ` (${summary})` : '')
      );
      invalidateCachedToken(configKey, accessToken);
      continue;
    }

    console.error(
      `[PayU PaymentLinks] Upstream HTTP ${response.statusCode} on ${method} ${url.pathname}` +
        (summary ? ` (${summary})` : '')
    );
    throw createClientError(
      summary
        ? `PayU Payment Links API returned HTTP ${response.statusCode} (${summary}).`
        : `PayU Payment Links API returned HTTP ${response.statusCode}.`,
      'PAYU_API_HTTP_ERROR',
      response.statusCode >= 400 && response.statusCode < 600 ? response.statusCode : 502,
      { payuHttpStatus: response.statusCode, payuErrorCode, payuMessage }
    );
  }

  throw createClientError('PayU Payment Links API request failed after token refresh.', 'PAYU_API_HTTP_ERROR', 502);
}

function amountMatches(actual: unknown, expected: number): boolean {
  const numericAmount = Number(actual);
  if (!Number.isFinite(numericAmount) || !Number.isFinite(expected)) {
    return false;
  }
  return Math.round(numericAmount * 100) === Math.round(expected * 100);
}

function currencyMatches(actual: unknown, expectedCurrency: string): boolean {
  if (actual === undefined || actual === null || String(actual).trim() === '') {
    return true;
  }
  return String(actual).trim().toUpperCase() === expectedCurrency.trim().toUpperCase();
}

function extractTransactions(payload: Record<string, unknown>): {
  transactions: PayuLinkTransaction[];
  pages: number;
} {
  const result = payload.result;
  if (Array.isArray(result)) {
    return { transactions: result as PayuLinkTransaction[], pages: 1 };
  }
  if (!result || typeof result !== 'object') {
    throw createClientError('PayU transaction response has an invalid result.', 'PAYU_TXNS_INVALID_RESPONSE');
  }

  const resultObj = result as Record<string, unknown>;
  if (!Array.isArray(resultObj.data)) {
    throw createClientError('PayU transaction response has no transaction list.', 'PAYU_TXNS_INVALID_RESPONSE');
  }
  const pages = resultObj.pages === undefined ? 1 : Number(resultObj.pages);
  if (!Number.isInteger(pages) || pages < 1) {
    throw createClientError('PayU transaction response has invalid pagination data.', 'PAYU_TXNS_INVALID_RESPONSE');
  }
  return { transactions: resultObj.data as PayuLinkTransaction[], pages };
}

export function classifyPayuTransactions(
  payload: unknown,
  expectedAmount: number,
  expectedCurrency = 'INR'
): PayuLinkTransactionOutcome {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw createClientError('PayU transaction response is invalid.', 'PAYU_TXNS_INVALID_RESPONSE');
  }

  const response = payload as Record<string, unknown>;
  if (response.status !== 0) {
    throw createClientError('PayU transaction status could not be verified.', 'PAYU_TXNS_UNVERIFIED');
  }

  const { transactions, pages } = extractTransactions(response);
  if (pages !== 1) {
    return {
      status: 'PENDING',
      message: 'PayU returned paginated transaction data that is pending verification.'
    };
  }

  if (transactions.length === 0) {
    return {
      status: 'PENDING',
      message: 'No PayU transaction attempts have been recorded yet.'
    };
  }

  for (const txn of transactions) {
    if (!txn || typeof txn !== 'object' || Array.isArray(txn)) continue;
    const status = typeof txn.status === 'string' ? txn.status.trim().toLowerCase() : '';
    const transactionId =
      typeof txn.transactionId === 'string' && txn.transactionId.trim()
        ? txn.transactionId.trim()
        : typeof txn.txnid === 'string' && txn.txnid.trim()
          ? txn.txnid.trim()
          : typeof txn.mihpayid === 'string' && txn.mihpayid.trim()
            ? txn.mihpayid.trim()
            : '';

    if (PAYU_SUCCESS_STATUSES.has(status) && transactionId) {
      const txnAmount =
        txn.amount !== undefined && txn.amount !== null && String(txn.amount).trim() !== ''
          ? txn.amount
          : txn.settledAmount;
      if (!amountMatches(txnAmount, expectedAmount)) {
        throw createClientError(
          'PayU transaction amount does not match expected order amount.',
          'PAYU_TXN_AMOUNT_MISMATCH',
          400
        );
      }
      if (!currencyMatches((txn as Record<string, unknown>).currency, expectedCurrency)) {
        throw createClientError(
          'PayU transaction currency does not match expected order currency.',
          'PAYU_TXN_CURRENCY_MISMATCH',
          400
        );
      }
      return {
        status: 'SUCCESS',
        transactionId,
        mode: typeof txn.mode === 'string' ? txn.mode.trim() : undefined,
        message: 'Payment verified successfully with PayU.'
      };
    }
  }

  const refundedTxn = [...transactions].reverse().find((txn) => {
    const status = typeof txn?.status === 'string' ? txn.status.trim().toLowerCase() : '';
    return PAYU_REFUND_STATUSES.has(status);
  });

  if (refundedTxn) {
    const transactionId =
      typeof refundedTxn.transactionId === 'string' && refundedTxn.transactionId.trim()
        ? refundedTxn.transactionId.trim()
        : typeof refundedTxn.txnid === 'string' && refundedTxn.txnid.trim()
          ? refundedTxn.txnid.trim()
          : typeof refundedTxn.mihpayid === 'string' && refundedTxn.mihpayid.trim()
            ? refundedTxn.mihpayid.trim()
            : 'UNKNOWN';
    return {
      status: 'REFUNDED',
      transactionId,
      mode: typeof refundedTxn.mode === 'string' ? refundedTxn.mode.trim() : undefined,
      message: 'Payment was refunded on PayU.'
    };
  }

  const hasNonTerminal = transactions.some((txn) => {
    const status = typeof txn?.status === 'string' ? txn.status.trim().toLowerCase() : '';
    return !status || !PAYU_TERMINAL_FAILURE_STATUSES.has(status);
  });

  if (hasNonTerminal) {
    return {
      status: 'PENDING',
      message: 'PayU payment is still pending confirmation.'
    };
  }

  const cancelledTxn = [...transactions].reverse().find((txn) => {
    const status = typeof txn?.status === 'string' ? txn.status.trim().toLowerCase() : '';
    return status === 'usercancelled';
  });

  if (cancelledTxn) {
    const transactionId =
      typeof cancelledTxn.transactionId === 'string' && cancelledTxn.transactionId.trim()
        ? cancelledTxn.transactionId.trim()
        : typeof cancelledTxn.txnid === 'string' && cancelledTxn.txnid.trim()
          ? cancelledTxn.txnid.trim()
          : 'UNKNOWN';
    return {
      status: 'CANCELLED',
      transactionId,
      mode: typeof cancelledTxn.mode === 'string' ? cancelledTxn.mode.trim() : undefined,
      message: 'Payment was cancelled.'
    };
  }

  const lastTxn = transactions[transactions.length - 1];
  const failedTxnId =
    typeof lastTxn?.transactionId === 'string' && lastTxn.transactionId.trim()
      ? lastTxn.transactionId.trim()
      : typeof lastTxn?.txnid === 'string' && lastTxn.txnid.trim()
        ? lastTxn.txnid.trim()
        : 'UNKNOWN';

  return {
    status: 'FAILED',
    transactionId: failedTxnId,
    mode: typeof lastTxn?.mode === 'string' ? lastTxn.mode.trim() : undefined,
    message: 'Payment failed on PayU.'
  };
}

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_FALLBACK_WINDOW_DAYS = 30;

function formatIstDateYyyyMmDd(ms: number): string {
  const ist = new Date(ms + IST_OFFSET_MS);
  const year = ist.getUTCFullYear();
  const month = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const day = String(ist.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function buildPayuTxnsDateWindow(
  paymentCreatedAt?: Date | string | null,
  nowMs: number = Date.now()
): { dateFrom: string; dateTo: string } {
  let startMs: number | null = null;
  if (paymentCreatedAt !== undefined && paymentCreatedAt !== null && String(paymentCreatedAt).trim() !== '') {
    const parsed = paymentCreatedAt instanceof Date ? paymentCreatedAt.getTime() : Date.parse(String(paymentCreatedAt));
    if (Number.isFinite(parsed)) {
      startMs = parsed - ONE_DAY_MS;
    }
  }

  if (startMs === null) {
    startMs = nowMs - DEFAULT_FALLBACK_WINDOW_DAYS * ONE_DAY_MS;
  }

  const endMs = Math.max(nowMs + ONE_DAY_MS, startMs + ONE_DAY_MS);
  return {
    dateFrom: formatIstDateYyyyMmDd(startMs),
    dateTo: formatIstDateYyyyMmDd(endMs)
  };
}

export class PayuPaymentLinksClient {
  public static async createPaymentLink(
    payload: PayuPaymentLinkRequest
  ): Promise<PayuPaymentLinkResult> {
    const formattedInvoiceNumber = formatPayuInvoiceNumber(payload.invoiceNumber);
    const requestPayload: PayuPaymentLinkRequest = {
      ...payload,
      invoiceNumber: formattedInvoiceNumber
    };
    const config = getPayuPaymentLinksConfig();
    const response = await requestJson<Record<string, unknown>>(
      config,
      '/payment-links',
      'POST',
      requestPayload as unknown as Record<string, unknown>
    );

    if (
      response.status !== 0 ||
      !response.result ||
      typeof response.result !== 'object' ||
      Array.isArray(response.result)
    ) {
      throw createClientError('PayU did not confirm Payment Link creation.', 'PAYU_LINK_CREATE_REJECTED', 502);
    }

    const result = response.result as Record<string, unknown>;
    const invoiceNumber = typeof result.invoiceNumber === 'string' ? result.invoiceNumber.trim() : '';
    const paymentLink = typeof result.paymentLink === 'string' ? result.paymentLink.trim() : '';
    const totalAmount = Number(result.totalAmount);

    let url: URL | null = null;
    try {
      url = new URL(paymentLink);
    } catch {
      url = null;
    }

    if (
      invoiceNumber !== formattedInvoiceNumber ||
      !url ||
      url.protocol !== 'https:' ||
      !Number.isFinite(totalAmount) ||
      Math.abs(totalAmount - payload.subAmount) > 0.01 ||
      result.active !== true ||
      result.isPartialPaymentAllowed !== false
    ) {
      throw createClientError('PayU Payment Link response failed validation.', 'PAYU_LINK_INVALID_RESPONSE', 502);
    }

    return { invoiceNumber, paymentLink: url.toString(), totalAmount };
  }

  public static async fetchTransactionDetails(
    invoiceNumber: string,
    expectedAmount: number,
    expectedCurrency = 'INR',
    options?: { paymentCreatedAt?: Date | string | null }
  ): Promise<PayuLinkTransactionOutcome> {
    const rawInvoice = String(invoiceNumber || '').trim();
    if (!rawInvoice) {
      throw createClientError('Payment Link invoice number is required.', 'PAYU_TXNS_INVALID_INVOICE', 400);
    }
    const cleanInvoiceNumber = formatPayuInvoiceNumber(rawInvoice);
    const config = getPayuPaymentLinksConfig();
    const { dateFrom, dateTo } = buildPayuTxnsDateWindow(options?.paymentCreatedAt);
    const query = new URLSearchParams({
      pageSize: '10',
      dateFrom,
      dateTo
    }).toString();
    const path = `/payment-links/${encodeURIComponent(cleanInvoiceNumber)}/txns?${query}`;
    const response = await requestJson<Record<string, unknown>>(config, path, 'GET');
    return classifyPayuTransactions(response, expectedAmount, expectedCurrency);
  }
}
