import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createLogger } from '@plexai-mw/logger';
import {
  ALL_QUEUES,
  DEFAULT_RETRY_POLICY,
  InvalidJobPayloadError,
  OutboxRelay,
  QUEUES,
  QueueClient,
  SCHEDULER_QUEUES,
  defineQueue,
  type OutboxRow,
  type OutboxStore,
} from './index.js';

const silent = createLogger('queue-test', { level: 'silent' });

describe('queue definitions', () => {
  it('merges retry policy overrides onto the default', () => {
    const q = defineQueue('x.y', z.object({}), { retryLimit: 1 });
    expect(q.policy).toEqual({ ...DEFAULT_RETRY_POLICY, retryLimit: 1 });
  });

  it('has unique queue names, all valid for BullMQ (no ":")', () => {
    const names = ALL_QUEUES.map((q) => q.name);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).toMatch(/^[\w.\-/]+$/);
  });

  it('gives ghl queues extra retries for 429s', () => {
    expect(QUEUES.ghlUpsertContact.policy.retryLimit).toBeGreaterThan(DEFAULT_RETRY_POLICY.retryLimit);
  });

  it('lists the scheduler queues', () => {
    expect(SCHEDULER_QUEUES.map((q) => q.name).sort()).toEqual([
      'scheduler.inactivityCheck',
      'scheduler.pollGhl',
      'scheduler.pollPlexai',
      'scheduler.pollStripe',
      'scheduler.reconcile',
    ]);
  });

  it('publish validates before touching Redis or the outbox', async () => {
    // Unreachable Redis (lazy connect): validation must fail first.
    const client = new QueueClient({ redisUrl: 'redis://127.0.0.1:1', logger: silent });
    const outbox = { add: vi.fn() };
    await expect(client.publish(QUEUES.billingVerifyPayment, { eventId: 'not-a-uuid' })).rejects.toBeInstanceOf(InvalidJobPayloadError);
    await expect(client.publish(QUEUES.billingVerifyPayment, { eventId: 'nope' }, { outbox })).rejects.toBeInstanceOf(InvalidJobPayloadError);
    expect(outbox.add).not.toHaveBeenCalled();
  });

  it('publish with an outbox only writes the row (no Redis)', async () => {
    const client = new QueueClient({ redisUrl: 'redis://127.0.0.1:1', logger: silent });
    const rows: OutboxRow[] = [];
    const eventId = randomUUID();
    const id = await client.publish(QUEUES.billingVerifyPayment, { eventId }, { outbox: { add: async (r) => void rows.push(r) } });
    expect(rows).toEqual([{ id, queue: 'billing.verifyPayment', data: { eventId } }]);
    expect(client.redis.status).toBe('wait'); // never connected
  });
});

describe.skipIf(!process.env.REDIS_URL)('queue against Redis', () => {
  const prefix = `test-${randomUUID().slice(0, 8)}`;
  const q = defineQueue(`test.queue-${randomUUID().slice(0, 8)}`, z.object({ eventId: z.uuid(), failFirst: z.number() }), {
    retryLimit: 2,
    retryDelay: 1,
    retryBackoff: false,
  });
  let client: QueueClient;

  beforeAll(async () => {
    client = new QueueClient({ redisUrl: process.env.REDIS_URL!, logger: silent, prefix });
    await client.start([q]);
  });

  afterAll(async () => {
    await client.queueFor(q).obliterate({ force: true });
    for (const key of await client.redis.keys(`${prefix}:*`)) await client.redis.del(key);
    await client.stop({ graceful: false });
  });

  it('retries a failing job and passes validated data + context to the handler', async () => {
    const eventId = randomUUID();
    const seen: Array<{ retryCount: number; eventId: string }> = [];
    const done = new Promise<void>((resolve) => {
      void client.subscribe(q, async (data, ctx) => {
        seen.push({ retryCount: ctx.retryCount, eventId: data.eventId });
        if (ctx.retryCount < data.failFirst) throw new Error('boom');
        resolve();
      });
    });
    const jobId = await client.publish(q, { eventId, failFirst: 1 });
    await done;
    expect(seen).toEqual([
      { retryCount: 0, eventId },
      { retryCount: 1, eventId },
    ]);
    // Indexed under its Event for the admin API.
    expect(await client.eventJobRefs(eventId)).toEqual([{ queue: q.name, jobId }]);
  });

  it('adding the same job id twice creates one job', async () => {
    const eventId = randomUUID();
    const jobId = randomUUID();
    await client.enqueue(q, { eventId, failFirst: 0 }, { jobId });
    await client.enqueue(q, { eventId, failFirst: 0 }, { jobId });
    expect(await client.eventJobRefs(eventId)).toEqual([{ queue: q.name, jobId }]);
    const job = await client.queueFor(q).getJob(jobId);
    expect(job?.id).toBe(jobId);
  });

  it('the outbox relay sends each row once, as a job with the row id', async () => {
    const eventId = randomUUID();
    const rows: Array<OutboxRow & { sent: boolean }> = [
      { id: randomUUID(), queue: q.name, data: { eventId, failFirst: 0 }, sent: false },
      { id: randomUUID(), queue: 'no.such.queue', data: {}, sent: false },
    ];
    const failures: string[] = [];
    const store: OutboxStore = {
      claim: async () => rows.filter((r) => !r.sent && !failures.includes(r.id)),
      markSent: async (ids) => rows.forEach((r) => (r.sent ||= ids.includes(r.id))),
      markFailed: async (id) => void failures.push(id),
    };
    const relay = new OutboxRelay({ store, queue: client, logger: silent, queues: [q] });
    expect(await relay.flush()).toBe(1);
    expect(await relay.flush()).toBe(0);
    expect(rows.map((r) => r.sent)).toEqual([true, false]);
    expect(failures).toEqual([rows[1].id]);
    expect(await client.eventJobRefs(eventId)).toEqual([{ queue: q.name, jobId: rows[0].id }]);
  });

  it('registers a repeatable job once, however often it is set', async () => {
    await client.schedule(q, 'every-hour', { pattern: '0 * * * *' }, { eventId: randomUUID(), failFirst: 0 });
    await client.schedule(q, 'every-hour', { pattern: '0 * * * *' }, { eventId: randomUUID(), failFirst: 0 });
    const schedulers = await client.queueFor(q).getJobSchedulers();
    expect(schedulers.map((s) => s.key)).toEqual(['every-hour']);
    await client.queueFor(q).removeJobScheduler('every-hour');
  });
});
