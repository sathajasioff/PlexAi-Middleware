import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ConfigError, baseEnv, encryptionEnv, ghlEnv, loadConfig } from './index.js';

const DB = 'postgresql://u:p@localhost:5432/db';
const REDIS = 'redis://localhost:6379';

describe('loadConfig', () => {
  it('applies defaults and returns a frozen object', () => {
    const c = loadConfig(baseEnv, { DATABASE_URL: DB, REDIS_URL: REDIS });
    expect(c).toMatchObject({ NODE_ENV: 'development', LOG_LEVEL: 'info', DATABASE_URL: DB, REDIS_URL: REDIS });
    expect(Object.isFrozen(c)).toBe(true);
  });

  it('only requires the fragments a service asks for', () => {
    expect(() => loadConfig(baseEnv, { DATABASE_URL: DB, REDIS_URL: REDIS })).not.toThrow();
    expect(() => loadConfig({ ...baseEnv, ...ghlEnv }, { DATABASE_URL: DB, REDIS_URL: REDIS })).toThrow(ConfigError);
  });

  it('treats empty values as missing and lists every problem', () => {
    try {
      loadConfig({ ...baseEnv, ...ghlEnv }, { DATABASE_URL: DB, REDIS_URL: REDIS, GHL_LOCATION_ID: '' });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).problems).toEqual([
        'GHL_LOCATION_ID: is required',
        'GHL_PRIVATE_INTEGRATION_TOKEN: is required',
      ]);
    }
  });

  it('never includes values in error messages', () => {
    const secret = 'mysql://super-secret-password@host/db';
    try {
      loadConfig(baseEnv, { DATABASE_URL: secret, REDIS_URL: REDIS });
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).toContain('DATABASE_URL');
      expect((err as Error).message).not.toContain('super-secret-password');
    }
  });

  it('validates ENCRYPTION_KEY length', () => {
    const good = Buffer.alloc(32, 1).toString('base64');
    const bad = Buffer.alloc(16, 1).toString('base64');
    expect(loadConfig(encryptionEnv, { ENCRYPTION_KEY: good }).ENCRYPTION_KEY).toBe(good);
    expect(() => loadConfig(encryptionEnv, { ENCRYPTION_KEY: bad })).toThrow(/32 bytes/);
  });

  it('coerces numbers', () => {
    expect(loadConfig({ PORT: z.coerce.number() }, { PORT: '4100' }).PORT).toBe(4100);
  });
});
