import { describe, expect, it } from 'vitest';
import { DecryptionError, decrypt, encrypt, generateEncryptionKey, parseEncryptionKey } from './index.js';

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
