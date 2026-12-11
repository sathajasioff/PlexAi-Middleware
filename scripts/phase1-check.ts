// Phase 1 "Done when" check (docs/ROADMAP.md), on the Phase 7 queue (BullMQ on Redis):
//   a script publishes a job, a dummy worker processes it, a forced failure is retried, and a
//   repeatable job fires on its own.
//
// Run: npm run check:phase1   (needs local Postgres + Redis: `docker compose up postgres redis -d`, `npm run db:migrate`)
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { baseEnv, loadConfig } from '@plexai-mw/config';
import { disconnectPrisma, getPrisma } from '@plexai-mw/db';
import { createLogger } from '@plexai-mw/logger';
import { InvalidJobPayloadError, QUEUES, QueueClient, defineQueue } from '@plexai-mw/queue';

const config = loadConfig(baseEnv);
const log = createLogger('phase1-check', { level: config.LOG_LEVEL });
// Own key prefix, so the check never touches the dev services' queues and cleans up fully.
const PREFIX = `phase1-check-${randomUUID().slice(0, 8)}`;

// Throwaway queue with short delays so the check finishes in seconds.
const smokeQueue = defineQueue(
  'dev.phase1-check',
  z.object({ eventId: z.uuid(), label: z.string(), failFirst: z.number().int().nonnegative() }),
  { retryLimit: 3, retryDelay: 1, retryBackoff: true, retryDelayMax: 2, expireInSeconds: 30 },
);
const tickQueue = defineQueue('dev.phase1-tick', z.object({}), { retryLimit: 0 });

const results: Array<{ check: string; ok: boolean; detail: string }> = [];
const record = (check: string, ok: boolean, detail: string) => results.push({ check, ok, detail });

async function waitForFinalState(queue: QueueClient, id: string, timeoutMs = 60_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await (await queue.queueFor(smokeQueue).getJob(id))?.getState();
    if (state === 'completed' || state === 'failed') return state;
    await new Promise((r) => setTimeout(r, 300));
  }
  return 'timeout';
}

async function main() {
  // 1. Database reachable and the migrations applied (Postgres stays the system of record).
  const prisma = getPrisma();
  const events = await prisma.event.count();
  const outbox = await prisma.outbox.count();
  record('db: Prisma client + migrations', true, `Event (${events} rows) and Outbox (${outbox} rows) reachable`);

  // 2. Redis reachable, with AOF persistence (jobs survive a Redis restart).
  const queue = new QueueClient({ redisUrl: config.REDIS_URL, logger: log, prefix: PREFIX });
  await queue.start([smokeQueue, tickQueue]);
  const [, aof] = (await queue.redis.config('GET', 'appendonly')) as [string, string];
  const [, eviction] = (await queue.redis.config('GET', 'maxmemory-policy')) as [string, string];
  record('redis: reachable, AOF on, no eviction', aof === 'yes' && eviction === 'noeviction', `appendonly=${aof}, maxmemory-policy=${eviction}`);

  // 3. publish() rejects a payload that does not match the contract.
  try {
    await queue.publish(QUEUES.plexaiCreateUser, { email: 'not-an-email' } as never);
    record('contracts: invalid payload rejected', false, 'publish accepted an invalid payload');
  } catch (err) {
    record('contracts: invalid payload rejected', err instanceof InvalidJobPayloadError, (err as Error).message.slice(0, 90) + '…');
  }

  // 4. Dummy worker: fails the first `failFirst` attempts of each job, then succeeds.
  const attempts = new Map<string, number>();
  await queue.subscribe(smokeQueue, async (data, ctx) => {
    attempts.set(ctx.jobId, (attempts.get(ctx.jobId) ?? 0) + 1);
    ctx.log.info({ label: data.label }, 'dummy worker running');
    if (ctx.retryCount < data.failFirst) throw new Error(`forced failure #${ctx.retryCount + 1}`);
  });

  const happy = await queue.publish(smokeQueue, { eventId: randomUUID(), label: 'happy', failFirst: 0 });
  const flaky = await queue.publish(smokeQueue, { eventId: randomUUID(), label: 'flaky', failFirst: 2 });
  const broken = await queue.publish(smokeQueue, { eventId: randomUUID(), label: 'broken', failFirst: 99 });

  // 5. A repeatable job (job scheduler) fires by itself: every second here.
  let ticks = 0;
  await queue.subscribe(tickQueue, async () => void ticks++);
  await queue.schedule(tickQueue, 'phase1-tick', { everyMs: 1000 }, {});

  const [happyState, flakyState, brokenState] = await Promise.all([
    waitForFinalState(queue, happy),
    waitForFinalState(queue, flaky),
    waitForFinalState(queue, broken),
  ]);
  const max = smokeQueue.policy.retryLimit + 1;

  record('worker: job processed', happyState === 'completed' && attempts.get(happy) === 1, `state=${happyState}, attempts=${attempts.get(happy)}`);
  record('retry: forced failure retried, then succeeded', flakyState === 'completed' && attempts.get(flaky) === 3,
    `state=${flakyState}, attempts=${attempts.get(flaky)} (failed 2, succeeded on 3rd)`);
  record('retry: gives up after retryLimit', brokenState === 'failed' && attempts.get(broken) === max, `state=${brokenState}, attempts=${attempts.get(broken)}/${max}`);
  record('schedule: repeatable job fires on its own', ticks >= 2, `${ticks} runs`);

  await queue.queueFor(tickQueue).removeJobScheduler('phase1-tick');
  await queue.stop({ graceful: false });
}

main()
  .catch((err) => {
    record('unexpected error', false, err instanceof Error ? err.message : String(err));
  })
  .finally(async () => {
    // Remove everything under the check's prefix.
    const cleanup = new QueueClient({ redisUrl: config.REDIS_URL, logger: createLogger('phase1-check', { level: 'silent' }) });
    await cleanup.start();
    for (const key of await cleanup.redis.keys(`${PREFIX}:*`)) await cleanup.redis.del(key);
    await cleanup.stop();
    await disconnectPrisma();
    console.log('\nPhase 1 check');
    for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.check.padEnd(48)} ${r.detail}`);
    const ok = results.length > 0 && results.every((r) => r.ok);
    console.log(ok ? '\nRESULT: PASS\n' : '\nRESULT: FAIL\n');
    process.exit(ok ? 0 : 1);
  });
