import jwt from 'jsonwebtoken';

/**
 * In-Memory Token Blocklist for Revoked JWTs on Logout.
 * Automatically prunes expired entries and bounds memory usage.
 */
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_BLOCKLIST_SIZE = 10000;

export const tokenBlocklist = new Map<string, number>();

function pruneExpiredTokens(now: number): void {
  for (const [tok, expMs] of tokenBlocklist.entries()) {
    if (expMs <= now) {
      tokenBlocklist.delete(tok);
    }
  }
}

export function isTokenBlocked(token: string): boolean {
  const expMs = tokenBlocklist.get(token);
  if (expMs === undefined) {
    return false;
  }
  if (expMs <= Date.now()) {
    tokenBlocklist.delete(token);
    return false;
  }
  return true;
}

export function addToBlocklist(token: string): void {
  const clean = (token || '').trim();
  if (!clean) return;

  const now = Date.now();
  pruneExpiredTokens(now);

  let expiresAtMs = now + DEFAULT_TTL_MS;
  try {
    const decoded = jwt.decode(clean) as { exp?: number } | null;
    if (decoded && typeof decoded.exp === 'number' && decoded.exp > 0) {
      expiresAtMs = decoded.exp * 1000;
    }
  } catch {
    // Keep fallback TTL if token cannot be decoded
  }

  if (expiresAtMs <= now) {
    return;
  }

  if (tokenBlocklist.size >= MAX_BLOCKLIST_SIZE) {
    const oldestKey = tokenBlocklist.keys().next().value;
    if (oldestKey) {
      tokenBlocklist.delete(oldestKey);
    }
  }

  tokenBlocklist.set(clean, expiresAtMs);
}
