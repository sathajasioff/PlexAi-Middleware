// Phase 1 "Done when" check (docs/ROADMAP.md):
//   a script publishes a job, a dummy worker processes it, and a forced failure is retried.
//
// Run: npm run check:phase1   (needs local Postgres: `docker compose up postgres -d`, `npm run db:migrate`)
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { baseEnv, loadConfig } from '@plexai-mw/config';
import { disconnectPrisma, getPrisma } from '@plexai-mw/db';
import { createLogger } from '@plexai-mw/logger';
import { ALL_QUEUES, InvalidJobPayloadError, QUEUES, QueueClient, defineQueue } from '@plexai-mw/queue';

const config = loadConfig(baseEnv);
const log = createLogger('phase1-check', { level: config.LOG_LEVEL });

// Throwaway queue with short delays so the check finishes in seconds.
const smokeQueue = defineQueue(
  'dev.phase1-check',
  z.object({ eventId: z.uuid(), label: z.string(), failFirst: z.number().int().nonnegative() }),
  { retryLimit: 3, retryDelay: 1, retryBackoff: true, retryDelayMax: 2, expireInSeconds: 30 },
);

const results: Array<{ check: string; ok: boolean; detail: string }> = [];
const record = (check: string, ok: boolean, detail: string) => results.push({ check, ok, detail });

async function waitForFinalState(queue: QueueClient, id: string, timeoutMs = 60_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [job] = await queue.boss.findJobs(smokeQueue.name, { id });
    if (job && (job.state === 'completed' || job.state === 'failed')) return job.state;
    await new Promise((r) => setTimeout(r, 300));
  }
  return 'timeout';
}

async function main() {
  // 1. Database reachable and the first migration applied.
  const prisma = getPrisma();
  const events = await prisma.event.count();
  record('db: Prisma client + migration', true, `Event table reachable (${events} rows)`);

  // 2. pg-boss starts and every production queue is created with its retry policy.
  const queue = new QueueClient({ connectionString: config.DATABASE_URL, logger: log });
  await queue.start([...ALL_QUEUES, smokeQueue]);
  const created = await queue.boss.getQueues(ALL_QUEUES.map((q) => q.name));
  record('queue: production queues created', created.length === ALL_QUEUES.length, `${created.length}/${ALL_QUEUES.length} queues`);

  // 3. publish() rejects a payload that does not match the contract.
  try {
    await queue.publish(QUEUES.plexaiCreateUser, { email: 'not-an-email' } as never);
    record('contracts: invalid payload rejected', false, 'publish accepted an invalid payload');
  } catch (err) {
    record('contracts: invalid payload rejected', err instanceof InvalidJobPayloadError, (err as Error).message.slice(0, 90) + '…');
  }

  // 4. Dummy worker: fails the first `failFirst` attempts of each job, then succeeds.
  const attempts = new Map<string, number>();
  await queue.subscribe(
    smokeQueue,
    async (data, ctx) => {
      attempts.set(ctx.jobId, (attempts.get(ctx.jobId) ?? 0) + 1);
      ctx.log.info({ label: data.label }, 'dummy worker running');
      if (ctx.retryCount < data.failFirst) throw new Error(`forced failure #${ctx.retryCount + 1}`);
    },
    { pollingIntervalSeconds: 0.5 },
  );

  const happy = await queue.publish(smokeQueue, { eventId: randomUUID(), label: 'happy', failFirst: 0 });
  const flaky = await queue.publish(smokeQueue, { eventId: randomUUID(), label: 'flaky', failFirst: 2 });
  const broken = await queue.publish(smokeQueue, { eventId: randomUUID(), label: 'broken', failFirst: 99 });
  if (!happy || !flaky || !broken) throw new Error('publish returned no job id');

  const [happyState, flakyState, brokenState] = await Promise.all([
    waitForFinalState(queue, happy),
    waitForFinalState(queue, flaky),
    waitForFinalState(queue, broken),
  ]);
  const max = smokeQueue.policy.retryLimit + 1;

  record('worker: job processed', happyState === 'completed' && attempts.get(happy) === 1,
    `state=${happyState}, attempts=${attempts.get(happy)}`);
  record('retry: forced failure retried, then succeeded', flakyState === 'completed' && attempts.get(flaky) === 3,
    `state=${flakyState}, attempts=${attempts.get(flaky)} (failed 2, succeeded on 3rd)`);
  record('retry: gives up after retryLimit', brokenState === 'failed' && attempts.get(broken) === max,
    `state=${brokenState}, attempts=${attempts.get(broken)}/${max}`);

  await queue.stop({ graceful: false });
  // Clean up the throwaway queue with a fresh short-lived client.
  const cleanup = new QueueClient({ connectionString: config.DATABASE_URL, logger: createLogger('phase1-check', { level: 'silent' }) });
  await cleanup.boss.start();
  await cleanup.boss.deleteQueue(smokeQueue.name);
  await cleanup.boss.stop({ graceful: false });
}

main()
  .catch((err) => {
    record('unexpected error', false, err instanceof Error ? err.message : String(err));
  })
  .finally(async () => {
    await disconnectPrisma();
    console.log('\nPhase 1 check');
    for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.check.padEnd(48)} ${r.detail}`);
    const ok = results.length > 0 && results.every((r) => r.ok);
    console.log(ok ? '\nRESULT: PASS\n' : '\nRESULT: FAIL\n');
    process.exit(ok ? 0 : 1);
  });
