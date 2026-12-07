import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

// AES-256-GCM for credentials stored in the db (e.g. `Connection.encryptedSecret`).
//
// Format: `v1.<iv>.<authTag>.<ciphertext>`, each part base64url. The version prefix allows key
// or algorithm rotation later without guessing the format of old rows.

const VERSION = 'v1';
const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const KEY_BYTES = 32;

export class DecryptionError extends Error {
  constructor(message = 'Unable to decrypt value') {
    super(message);
    this.name = 'DecryptionError';
  }
}

/** Decode and check a base64 key (the `ENCRYPTION_KEY` env var). */
export function parseEncryptionKey(base64Key: string): Buffer {
  const key = Buffer.from(base64Key, 'base64');
  if (key.length !== KEY_BYTES) {
    throw new Error(`Encryption key must be ${KEY_BYTES} bytes (base64-encoded)`);
  }
  return key;
}

/** Generate a new random key, base64-encoded, for `ENCRYPTION_KEY`. */
export function generateEncryptionKey(): string {
  return randomBytes(KEY_BYTES).toString('base64');
}

/**
 * Encrypt `plaintext`. `aad` (optional) binds the ciphertext to a context such as a row id, so
 * a value copied to another row fails to decrypt.
 */
export function encrypt(plaintext: string, key: Buffer, aad?: string): string {
  if (key.length !== KEY_BYTES) throw new Error(`Encryption key must be ${KEY_BYTES} bytes`);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  if (aad !== undefined) cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv, tag, ciphertext].map((p) => (typeof p === 'string' ? p : p.toString('base64url'))).join('.');
}

/** Decrypt a value from `encrypt`. Throws `DecryptionError` (with no detail) on any failure. */
export function decrypt(payload: string, key: Buffer, aad?: string): string {
  if (key.length !== KEY_BYTES) throw new Error(`Encryption key must be ${KEY_BYTES} bytes`);
  const parts = payload.split('.');
  if (parts.length !== 4 || parts[0] !== VERSION) throw new DecryptionError('Unsupported encrypted value format');
  const [, ivB64, tagB64, dataB64] = parts as [string, string, string, string];
  try {
    const iv = Buffer.from(ivB64, 'base64url');
    const tag = Buffer.from(tagB64, 'base64url');
    if (iv.length !== IV_BYTES || tag.length !== 16) throw new Error('bad lengths');
    const decipher = createDecipheriv(ALGORITHM, key, iv);
    if (aad !== undefined) decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    throw new DecryptionError();
  }
}
