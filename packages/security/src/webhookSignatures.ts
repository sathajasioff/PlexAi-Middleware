import { createHash, timingSafeEqual, type BinaryLike } from 'node:crypto';
import { verifyHmac } from './verifyHmac.js';

export type VerifyFailure = 'missing' | 'malformed' | 'stale' | 'mismatch';
export type VerifyResult = { ok: true } | { ok: false; reason: VerifyFailure };

export interface TimestampOptions {
  /** Max allowed clock difference, in seconds. Default 300 (5 minutes). */
  toleranceSeconds?: number;
  /** Current time in ms. Injected by tests. */
  now?: () => number;
}

/**
 * Constant-time comparison of two secrets (e.g. a static `X-Webhook-Secret` header).
 * Both sides are hashed first, so neither the content nor the length leaks through timing.
 */
export function safeEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

function checkTimestamp(timestamp: string, options: TimestampOptions): VerifyResult {
  if (!/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: 'malformed' };
  const tolerance = options.toleranceSeconds ?? 300;
  const nowSeconds = (options.now ?? Date.now)() / 1000;
  if (Math.abs(nowSeconds - Number(timestamp)) > tolerance) return { ok: false, reason: 'stale' };
  return { ok: true };
}

function signedPayload(timestamp: string, rawBody: BinaryLike): Buffer {
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody as string);
  return Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), body]);
}

/**
 * PlexAi scheme (docs/EVENTS.md §1.2):
 *   X-PlexAi-Timestamp: <unix seconds>
 *   X-PlexAi-Signature: sha256=hex(HMAC_SHA256(secret, "<timestamp>.<raw body>"))
 */
export function verifyTimestampedHmac(
  rawBody: Buffer | string,
  timestamp: string | null | undefined,
  signature: string | null | undefined,
  secret: string | null | undefined,
  options: TimestampOptions & { prefix?: string } = {},
): VerifyResult {
  if (!timestamp || !signature || !secret) return { ok: false, reason: 'missing' };
  const ts = checkTimestamp(timestamp, options);
  if (!ts.ok) return ts;
  const prefix = options.prefix ?? 'sha256=';
  return verifyHmac(signedPayload(timestamp, rawBody), signature, secret, { prefix })
    ? { ok: true }
    : { ok: false, reason: 'mismatch' };
}

/**
 * Stripe scheme: `Stripe-Signature: t=<unix seconds>,v1=<hex>[,v1=<hex>...]`, where each v1 is
 * hex(HMAC_SHA256(endpointSecret, "<t>.<raw body>")). Multiple v1 values appear during secret
 * rotation; any match is accepted. See https://docs.stripe.com/webhooks#verify-manually
 */
export function verifyStripeSignature(
  rawBody: Buffer | string,
  header: string | null | undefined,
  secret: string | null | undefined,
  options: TimestampOptions = {},
): VerifyResult {
  if (!header || !secret) return { ok: false, reason: 'missing' };
  let timestamp: string | undefined;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const key = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (key === 't' && timestamp === undefined) timestamp = value;
    else if (key === 'v1') signatures.push(value);
  }
  if (!timestamp || signatures.length === 0) return { ok: false, reason: 'malformed' };
  const ts = checkTimestamp(timestamp, options);
  if (!ts.ok) return ts;
  const payload = signedPayload(timestamp, rawBody);
  // Check every candidate (no early exit) so timing does not depend on which one matched.
  let matched = false;
  for (const sig of signatures) matched = verifyHmac(payload, sig, secret) || matched;
  return matched ? { ok: true } : { ok: false, reason: 'mismatch' };
}
