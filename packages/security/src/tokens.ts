import { createHmac, timingSafeEqual } from 'node:crypto';

// Minimal JWT (RFC 7519) with one fixed algorithm, HS256. The header is never trusted: a token is
// accepted only if it is exactly `{"alg":"HS256","typ":"JWT"}` and the HMAC matches. No `alg:none`,
// no algorithm confusion.

const HEADER = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));

export interface TokenClaims {
  /** Subject (the admin user id). */
  sub: string;
  /** Issued at / expires, in seconds since the epoch. */
  iat: number;
  exp: number;
  [claim: string]: unknown;
}

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

function sign(data: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(data).digest();
}

export function signToken(
  claims: { sub: string } & Record<string, unknown>,
  secret: string,
  ttlSeconds: number,
  now = Date.now(),
): { token: string; expiresAt: Date } {
  const iat = Math.floor(now / 1000);
  const exp = iat + ttlSeconds;
  const body = `${HEADER}.${b64url(JSON.stringify({ ...claims, iat, exp }))}`;
  return { token: `${body}.${sign(body, secret).toString('base64url')}`, expiresAt: new Date(exp * 1000) };
}

/** The claims of a valid, unexpired token; otherwise null (never throws). */
export function verifyToken(token: string, secret: string, now = Date.now()): TokenClaims | null {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== HEADER) return null;
  const expected = sign(`${parts[0]}.${parts[1]}`, secret);
  const actual = Buffer.from(parts[2]!, 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as TokenClaims;
    if (typeof claims.sub !== 'string' || typeof claims.exp !== 'number') return null;
    if (claims.exp * 1000 <= now) return null;
    return claims;
  } catch {
    return null;
  }
}
