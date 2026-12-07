import { describe, expect, it } from 'vitest';
import { DecryptionError, decrypt, encrypt, generateEncryptionKey, parseEncryptionKey, signHmac, verifyHmac } from './index.js';

describe('verifyHmac', () => {
  const secret = 'whsec_test';
  const body = '{"id":"evt_1","type":"user.registered"}';
  const sig = signHmac(body, secret);

  it('accepts a valid signature', () => {
    expect(verifyHmac(body, sig, secret)).toBe(true);
    expect(verifyHmac(Buffer.from(body), sig.toUpperCase(), secret)).toBe(true);
  });

  it('rejects a wrong secret, a tampered body, or a truncated signature', () => {
    expect(verifyHmac(body, sig, 'other')).toBe(false);
    expect(verifyHmac(body + ' ', sig, secret)).toBe(false);
    expect(verifyHmac(body, sig.slice(0, -2), secret)).toBe(false);
  });

  it('rejects missing/empty signature or secret without throwing', () => {
    expect(verifyHmac(body, undefined, secret)).toBe(false);
    expect(verifyHmac(body, '', secret)).toBe(false);
    expect(verifyHmac(body, sig, '')).toBe(false);
    expect(verifyHmac(body, 'zz-not-hex', secret)).toBe(false);
  });

  it('supports a scheme prefix and base64 signatures', () => {
    expect(verifyHmac(body, `sha256=${sig}`, secret, { prefix: 'sha256=' })).toBe(true);
    expect(verifyHmac(body, sig, secret, { prefix: 'sha256=' })).toBe(false);
    const b64 = signHmac(body, secret, { encoding: 'base64' });
    expect(verifyHmac(body, b64, secret, { encoding: 'base64' })).toBe(true);
  });
});

describe('AES-256-GCM encryption', () => {
  const key = parseEncryptionKey(generateEncryptionKey());

  it('round-trips and uses a fresh IV each time', () => {
    const a = encrypt('pit-123', key);
    const b = encrypt('pit-123', key);
    expect(a).not.toBe(b);
    expect(a.startsWith('v1.')).toBe(true);
    expect(decrypt(a, key)).toBe('pit-123');
    expect(decrypt(encrypt('', key), key)).toBe('');
  });

  it('fails on a wrong key or tampered ciphertext', () => {
    const enc = encrypt('secret', key);
    const other = parseEncryptionKey(generateEncryptionKey());
    expect(() => decrypt(enc, other)).toThrow(DecryptionError);
    const parts = enc.split('.');
    const last = parts[3]!;
    parts[3] = (last[0] === 'A' ? 'B' : 'A') + last.slice(1);
    expect(() => decrypt(parts.join('.'), key)).toThrow(DecryptionError);
  });

  it('binds to AAD when given', () => {
    const enc = encrypt('secret', key, 'connection-1');
    expect(decrypt(enc, key, 'connection-1')).toBe('secret');
    expect(() => decrypt(enc, key, 'connection-2')).toThrow(DecryptionError);
    expect(() => decrypt(enc, key)).toThrow(DecryptionError);
  });

  it('rejects malformed input and bad keys', () => {
    expect(() => decrypt('not-encrypted', key)).toThrow(DecryptionError);
    expect(() => decrypt('v2.a.b.c', key)).toThrow(DecryptionError);
    expect(() => parseEncryptionKey(Buffer.alloc(16).toString('base64'))).toThrow(/32 bytes/);
  });
});

import { safeEqual, verifyStripeSignature, verifyTimestampedHmac } from './index.js';

describe('safeEqual', () => {
  it('compares secrets', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
    expect(safeEqual('', '')).toBe(false);
    expect(safeEqual(undefined, 'abc')).toBe(false);
  });
});

describe('verifyTimestampedHmac (PlexAi)', () => {
  const secret = 'plexai-secret';
  const body = '{"id":"evt_1"}';
  const now = () => 1_767_225_600_000;
  const ts = '1767225600';
  const sig = `sha256=${signHmac(`${ts}.${body}`, secret)}`;

  it('accepts a fresh valid signature', () => {
    expect(verifyTimestampedHmac(body, ts, sig, secret, { now })).toEqual({ ok: true });
    expect(verifyTimestampedHmac(Buffer.from(body), ts, sig, secret, { now: () => now() + 299_000 })).toEqual({ ok: true });
  });

  it('rejects stale, missing, malformed and mismatched requests', () => {
    expect(verifyTimestampedHmac(body, ts, sig, secret, { now: () => now() + 301_000 })).toEqual({ ok: false, reason: 'stale' });
    expect(verifyTimestampedHmac(body, undefined, sig, secret, { now })).toEqual({ ok: false, reason: 'missing' });
    expect(verifyTimestampedHmac(body, 'yesterday', sig, secret, { now })).toEqual({ ok: false, reason: 'malformed' });
    expect(verifyTimestampedHmac(body + ' ', ts, sig, secret, { now })).toEqual({ ok: false, reason: 'mismatch' });
    // Replaying the body under a new timestamp invalidates the signature.
    expect(verifyTimestampedHmac(body, '1767225601', sig, secret, { now })).toEqual({ ok: false, reason: 'mismatch' });
  });
});

describe('verifyStripeSignature', () => {
  const secret = 'whsec_test';
  const body = '{"id":"evt_1","type":"checkout.session.completed"}';
  const t = '1767225600';
  const now = () => 1_767_225_600_000;
  const v1 = signHmac(`${t}.${body}`, secret);

  it('accepts a valid header, including during secret rotation', () => {
    expect(verifyStripeSignature(body, `t=${t},v1=${v1}`, secret, { now })).toEqual({ ok: true });
    expect(verifyStripeSignature(body, `t=${t},v1=${'0'.repeat(64)},v1=${v1},v0=abc`, secret, { now })).toEqual({ ok: true });
  });

  it('rejects bad headers', () => {
    expect(verifyStripeSignature(body, `t=${t},v1=${v1}`, 'whsec_other', { now })).toEqual({ ok: false, reason: 'mismatch' });
    expect(verifyStripeSignature(body, `v1=${v1}`, secret, { now })).toEqual({ ok: false, reason: 'malformed' });
    expect(verifyStripeSignature(body, `t=${t}`, secret, { now })).toEqual({ ok: false, reason: 'malformed' });
    expect(verifyStripeSignature(body, `t=${t},v1=${v1}`, secret, { now: () => now() + 600_000 })).toEqual({ ok: false, reason: 'stale' });
    expect(verifyStripeSignature(body, undefined, secret, { now })).toEqual({ ok: false, reason: 'missing' });
  });
});
