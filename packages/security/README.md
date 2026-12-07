# @plexai-mw/security

- `verifyHmac(rawBody, signatureHeader, secret, { algorithm, encoding, prefix })`: constant-time, never throws. Pass the **raw** body.
- `signHmac(...)`: produce a signature (tests, outgoing calls).
- `encrypt(plaintext, key, aad?)` / `decrypt(...)`: AES-256-GCM, format `v1.<iv>.<tag>.<ciphertext>`. Use `aad` (e.g. the row id) to bind a secret to its row.
- `parseEncryptionKey(process.env.ENCRYPTION_KEY)`, `generateEncryptionKey()`.
