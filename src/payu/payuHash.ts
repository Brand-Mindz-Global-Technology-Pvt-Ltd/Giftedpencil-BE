import crypto from 'crypto';

export interface PayuWebhookHashFields {
  status?: unknown;
  udf5?: unknown;
  udf4?: unknown;
  udf3?: unknown;
  udf2?: unknown;
  udf1?: unknown;
  email?: unknown;
  firstname?: unknown;
  productinfo?: unknown;
  amount?: unknown;
  txnid?: unknown;
  key?: unknown;
}

function normalizeHashField(val: unknown): string {
  if (val === undefined || val === null) return '';
  return String(val).trim();
}

/**
 * Computes PayU Payment Links webhook SHA-512 signature:
 * sha512(CLIENT_SECRET|status||||||udf5|udf4|udf3|udf2|udf1|email|firstname|productinfo|amount|txnid|key)
 * Note: amount is kept as the exact raw string from PayU without float normalization.
 */
export function computePayuWebhookHash(
  fields: PayuWebhookHashFields,
  clientSecret: string,
  expectedMerchantKey?: string
): string {
  const secret = String(clientSecret || '').trim();
  if (!secret) {
    throw new Error('PayU client secret is required for webhook hash verification.');
  }

  const key = expectedMerchantKey ? expectedMerchantKey.trim() : normalizeHashField(fields.key);
  const sequence = [
    secret,
    normalizeHashField(fields.status),
    '',
    '',
    '',
    '',
    '',
    normalizeHashField(fields.udf5),
    normalizeHashField(fields.udf4),
    normalizeHashField(fields.udf3),
    normalizeHashField(fields.udf2),
    normalizeHashField(fields.udf1),
    normalizeHashField(fields.email),
    normalizeHashField(fields.firstname),
    normalizeHashField(fields.productinfo),
    normalizeHashField(fields.amount),
    normalizeHashField(fields.txnid),
    key
  ].join('|');

  return crypto.createHash('sha512').update(sequence, 'utf8').digest('hex').toLowerCase();
}

/**
 * Constant-time SHA-512 comparison for PayU Payment Links webhooks.
 */
export function verifyPayuWebhookHash(
  fields: PayuWebhookHashFields,
  receivedHash: unknown,
  clientSecret: string,
  expectedMerchantKey?: string
): boolean {
  const actualHash = typeof receivedHash === 'string' ? receivedHash.trim().toLowerCase() : '';
  if (!actualHash || !/^[a-f0-9]{128}$/.test(actualHash)) {
    return false;
  }

  if (expectedMerchantKey && normalizeHashField(fields.key) !== expectedMerchantKey.trim()) {
    return false;
  }

  const expectedHash = computePayuWebhookHash(fields, clientSecret, expectedMerchantKey);
  const actualBuf = Buffer.from(actualHash, 'utf8');
  const expectedBuf = Buffer.from(expectedHash, 'utf8');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}
