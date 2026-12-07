import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createLogger } from '@plexai-mw/logger';
import { ALL_QUEUES, DEFAULT_RETRY_POLICY, InvalidJobPayloadError, QUEUES, QueueClient, defineQueue } from './index.js';

const silent = createLogger('queue-test', { level: 'silent' });

describe('queue definitions', () => {
  it('merges retry policy overrides onto the default', () => {
    const q = defineQueue('x.y', z.object({}), { retryLimit: 1 });
    expect(q.policy).toEqual({ ...DEFAULT_RETRY_POLICY, retryLimit: 1 });
  });

  it('has unique queue names, all valid for pg-boss', () => {
    const names = ALL_QUEUES.map((q) => q.name);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).toMatch(/^[\w.\-/]+$/);
  });

  it('gives ghl queues extra retries for 429s', () => {
    expect(QUEUES.ghlUpsertContact.policy.retryLimit).toBeGreaterThan(DEFAULT_RETRY_POLICY.retryLimit);
  });

  it('publish validates before touching the database', async () => {
    // Unreachable connection string: validation must fail first.
    const client = new QueueClient({ connectionString: 'postgres://nobody@127.0.0.1:1/none', logger: silent });
    await expect(client.publish(QUEUES.billingVerifyPayment, { eventId: 'not-a-uuid' })).rejects.toBeInstanceOf(
      InvalidJobPayloadError,
    );
  });
});

describe.skipIf(!process.env.DATABASE_URL)('queue against Postgres', () => {
  const q = defineQueue(`test.queue-${randomUUID().slice(0, 8)}`, z.object({ eventId: z.uuid(), failFirst: z.number() }), {
    retryLimit: 2,
    retryDelay: 1,
    retryBackoff: false,
  });
  let client: QueueClient;

  beforeAll(async () => {
    client = new QueueClient({ connectionString: process.env.DATABASE_URL!, logger: silent });
    await client.start([q]);
  });

  afterAll(async () => {
    await client.boss.deleteQueue(q.name);
    await client.stop({ graceful: false });
  });

  it('retries a failing job and passes validated data + context to the handler', async () => {
    const eventId = randomUUID();
    const seen: Array<{ retryCount: number; eventId: string }> = [];
    const done = new Promise<void>((resolve) => {
      void client.subscribe(
        q,
        async (data, ctx) => {
          seen.push({ retryCount: ctx.retryCount, eventId: data.eventId });
          if (ctx.retryCount < data.failFirst) throw new Error('boom');
          resolve();
        },
        { pollingIntervalSeconds: 0.5 },
      );
    });
    await client.publish(q, { eventId, failFirst: 1 });
    await done;
    expect(seen).toEqual([
      { retryCount: 0, eventId },
      { retryCount: 1, eventId },
    ]);
  });
});
