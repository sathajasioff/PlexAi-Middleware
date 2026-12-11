import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createLogger } from '@plexai-mw/logger';
import { PermanentJobError, QUEUES, QueueClient, defineQueue, describeError, isPermanentError, jobFailure, type EventStatusStore } from './index.js';

const silent = createLogger('monitoring-test', { level: 'silent' });

describe('error classification', () => {
  it('treats retryable === false as permanent, anything else as retryable', () => {
    expect(isPermanentError(new PermanentJobError('no'))).toBe(true);
    expect(isPermanentError(Object.assign(new Error('4xx'), { retryable: false }))).toBe(true);
    expect(isPermanentError(Object.assign(new Error('503'), { retryable: true }))).toBe(false);
    expect(isPermanentError(new Error('plain'))).toBe(false);
    expect(isPermanentError('string')).toBe(false);
  });

  it('describes errors without personal data, query strings or unbounded length', () => {
    const d = describeError(new Error('PlexAi GET /users?email=jane.doe+x@example.com failed (409): jane.doe+x@example.com exists'));
    expect(d).toBe('Error: PlexAi GET /users failed (409): [email] exists');
    expect(describeError(new Error('x'.repeat(2000))).length).toBeLessThanOrEqual(500);
    expect(describeError({ weird: true })).toBe('Unknown error');
  });

  it('keeps the alert queue out of monitoring, and monitors the others', () => {
    expect(QUEUES.notificationSendAlert.monitored).toBe(false);
    expect(QUEUES.plexaiCreateUser.monitored).toBe(true);
  });
});

describe.skipIf(!process.env.REDIS_URL)('monitoring against Redis', () => {
  const prefix = `test-${randomUUID().slice(0, 8)}`;
  const q = defineQueue(`test.monitor-${randomUUID().slice(0, 8)}`, z.object({ eventId: z.uuid(), mode: z.string(), failFirst: z.number() }), {
    retryLimit: 2,
    retryDelay: 1,
    retryBackoff: false,
  });
  type Call = [string, ...unknown[]];
  const calls = new Map<string, Call[]>();
  const log = (eventId: string, call: Call) => calls.set(eventId, [...(calls.get(eventId) ?? []), call]);
  const store: EventStatusStore = {
    markProcessing: async (id) => log(id, ['processing']),
    markDone: async (id) => log(id, ['done']),
    recordFailure: async (id, error, final) => log(id, ['failure', error, final]),
  };
  const attempts = new Map<string, number>();
  let client: QueueClient;
  let alerts: Array<{ severity: string; title: string; eventId?: string; key?: string }>;

  beforeAll(async () => {
    client = new QueueClient({
      redisUrl: process.env.REDIS_URL!,
      logger: silent,
      prefix,
      monitoring: { events: store, alerts: { warnAfterAttempts: 2, throttleSeconds: 60 } },
    });
    await client.start([q]);
    // Capture alerts instead of leaving real notification jobs in Redis.
    const publish = client.publish.bind(client);
    alerts = [];
    vi.spyOn(client, 'publish').mockImplementation(async (queue, data, options) => {
      if (queue.name !== QUEUES.notificationSendAlert.name) return publish(queue, data, options);
      alerts.push({ ...(data as { severity: string; title: string; eventId?: string }), key: options?.dedupe?.key });
      return 'alert';
    });
    await client.subscribe(
      q,
      async (data, ctx) => {
        attempts.set(data.eventId, ctx.retryCount + 1);
        if (data.mode === 'permanent') throw new PermanentJobError('ContactMap conflict for jane@example.com');
        if (ctx.retryCount < data.failFirst) throw new Error('PlexAi POST /users failed (503): down');
      },
    );
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await client.queueFor(q).obliterate({ force: true });
    for (const key of await client.redis.keys(`${prefix}:*`)) await client.redis.del(key);
    await client.stop({ graceful: false });
  });

  const settled = async (eventId: string, last: (c: Call) => boolean) => {
    await vi.waitFor(() => expect(calls.get(eventId)?.some(last)).toBe(true), { timeout: 20_000, interval: 200 });
    return calls.get(eventId)!;
  };
  const jobOf = async (eventId: string) => {
    const [ref] = await client.eventJobRefs(eventId);
    const job = await client.queueFor(q).getJob(ref.jobId);
    if (!job) throw new Error('job not found');
    return job;
  };
  const alertsFor = (eventId: string) => alerts.filter((a) => a.eventId === eventId).map((a) => `${a.severity}:${a.key}`);

  it('warns while retrying, then reports recovery and marks the event done', async () => {
    const eventId = randomUUID();
    await client.publish(q, { eventId, mode: 'flaky', failFirst: 2 });
    const seen = await settled(eventId, (c) => c[0] === 'done');
    expect(seen.map((c) => c[0])).toEqual(['processing', 'failure', 'processing', 'failure', 'processing', 'done']);
    expect(seen.filter((c) => c[0] === 'failure').map((c) => c[2])).toEqual([false, false]);
    expect(alertsFor(eventId)).toEqual([`warning:failing.${q.name}`, `info:recovered.${q.name}`]);
  });

  it('marks the event failed after the last retry and sends a critical alert', async () => {
    const eventId = randomUUID();
    await client.publish(q, { eventId, mode: 'down', failFirst: 99 });
    const seen = await settled(eventId, (c) => c[0] === 'failure' && c[2] === true);
    expect(attempts.get(eventId)).toBe(3);
    expect(seen.at(-1)).toEqual(['failure', 'Error: PlexAi POST /users failed (503): down', true]);
    expect(alertsFor(eventId)).toEqual([`warning:failing.${q.name}`, `critical:failed.${q.name}`]);
  });

  it('stops at once on a permanent error, without retries, and redacts the stored error', async () => {
    const eventId = randomUUID();
    await client.publish(q, { eventId, mode: 'permanent', failFirst: 0 });
    const seen = await settled(eventId, (c) => c[0] === 'failure');
    await new Promise((r) => setTimeout(r, 2500)); // longer than retryDelay: a retry would show up
    expect(attempts.get(eventId)).toBe(1);
    expect(seen).toEqual([['processing'], ['failure', 'PermanentJobError: ContactMap conflict for [email]', true]]);
    expect(alertsFor(eventId)).toEqual([`critical:failed.${q.name}`]);

    // Left `failed` in BullMQ with the redacted error, so the dashboard can show and retry it.
    const job = await jobOf(eventId);
    expect(await job.getState()).toBe('failed');
    expect(jobFailure(job)).toEqual({ error: 'PermanentJobError: ContactMap conflict for [email]', permanent: true, attempt: 1 });
    expect(job.stacktrace ?? []).toEqual([]);
  });

  it('a failed job can be retried once more (manual retry)', async () => {
    const eventId = randomUUID();
    await client.publish(q, { eventId, mode: 'down', failFirst: 3 }); // fails 3 attempts, would pass on the 4th
    await settled(eventId, (c) => c[0] === 'failure' && c[2] === true);
    const failed = await jobOf(eventId);
    await vi.waitFor(async () => expect(await failed.getState()).toBe('failed'), { timeout: 5000 });
    expect(jobFailure(await jobOf(eventId))).toMatchObject({ permanent: false, attempt: 3 });

    await failed.retry('failed');
    await settled(eventId, (c) => c[0] === 'done');
    expect(attempts.get(eventId)).toBe(4);
    await vi.waitFor(async () => expect(await (await jobOf(eventId)).getState()).toBe('completed'), { timeout: 5000 });
  });
});
