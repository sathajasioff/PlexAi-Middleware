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
