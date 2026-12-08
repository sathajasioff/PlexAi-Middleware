import { describe, expect, it } from 'vitest';
import { dummyPasswordHash, hashPassword, signToken, verifyPassword, verifyToken } from './index.js';

describe('passwords', () => {
  it('hashes with a random salt and verifies', async () => {
    const a = await hashPassword('correct horse battery');
    const b = await hashPassword('correct horse battery');
    expect(a).not.toBe(b);
    expect(a).toMatch(/^scrypt\$131072\$8\$1\$/);
    expect(await verifyPassword('correct horse battery', a)).toBe(true);
    expect(await verifyPassword('wrong horse battery', a)).toBe(false);
  });

  it('rejects malformed or hostile hashes without throwing', async () => {
    expect(await verifyPassword('x', 'plain')).toBe(false);
    expect(await verifyPassword('x', 'scrypt$999999999$8$1$AA$AA')).toBe(false);
    expect(await verifyPassword('x', await dummyPasswordHash())).toBe(false);
  });
});

describe('tokens', () => {
  const secret = 's'.repeat(32);

  it('round-trips claims until expiry', () => {
    const now = Date.UTC(2026, 11, 8);
    const { token, expiresAt } = signToken({ sub: 'admin-1', role: 'admin' }, secret, 3600, now);
    expect(expiresAt.toISOString()).toBe('2026-12-08T01:00:00.000Z');
    expect(verifyToken(token, secret, now + 1000)).toMatchObject({ sub: 'admin-1', role: 'admin' });
    expect(verifyToken(token, secret, now + 3600_000)).toBeNull();
  });

  it('rejects other secrets, tampering, alg:none and garbage', () => {
    const { token } = signToken({ sub: 'admin-1' }, secret, 3600);
    expect(verifyToken(token, 'x'.repeat(32))).toBeNull();
    const [h, , sig] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ sub: 'root', iat: 0, exp: 9e9 })).toString('base64url');
    expect(verifyToken(`${h}.${forged}.${sig}`, secret)).toBeNull();
    const none = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    expect(verifyToken(`${none}.${forged}.`, secret)).toBeNull();
    expect(verifyToken('a.b', secret)).toBeNull();
    expect(verifyToken('', secret)).toBeNull();
  });
});
