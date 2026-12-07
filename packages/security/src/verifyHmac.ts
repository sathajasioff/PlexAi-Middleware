import { createHmac, timingSafeEqual, type BinaryLike } from 'node:crypto';

export type HmacAlgorithm = 'sha256' | 'sha512' | 'sha1';
export type SignatureEncoding = 'hex' | 'base64';

export interface HmacOptions {
  algorithm?: HmacAlgorithm;
  encoding?: SignatureEncoding;
}

export interface VerifyHmacOptions extends HmacOptions {
  /** Optional scheme prefix on the header value, e.g. "sha256=". Stripped before comparing. */
  prefix?: string;
}

/** Compute an HMAC signature over the raw request body. */
export function signHmac(payload: BinaryLike, secret: string, options: HmacOptions = {}): string {
  const { algorithm = 'sha256', encoding = 'hex' } = options;
  return createHmac(algorithm, secret).update(payload).digest(encoding);
}

/**
 * Verify an HMAC signature in constant time.
 *
 * `payload` must be the raw request body exactly as received (not re-serialized JSON).
 * Returns false (never throws) for a missing, malformed or wrong signature, or an empty secret.
 */
export function verifyHmac(
  payload: BinaryLike,
  signature: string | null | undefined,
  secret: string | null | undefined,
  options: VerifyHmacOptions = {},
): boolean {
  const { algorithm = 'sha256', encoding = 'hex', prefix } = options;
  if (!secret || !signature) return false;

  let provided = signature.trim();
  if (prefix) {
    if (!provided.startsWith(prefix)) return false;
    provided = provided.slice(prefix.length);
  }

  const pattern = encoding === 'hex' ? /^[0-9a-fA-F]+$/ : /^[A-Za-z0-9+/_-]+={0,2}$/;
  if (!pattern.test(provided)) return false;

  const expected = createHmac(algorithm, secret).update(payload).digest();
  const actual = Buffer.from(provided, encoding);
  // timingSafeEqual throws on length mismatch; the length of a digest is not secret.
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}
