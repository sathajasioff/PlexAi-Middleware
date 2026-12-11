// Phase 7 "Done when" check (docs/ROADMAP.md), LOCAL rehearsal of the polling + BullMQ design:
//   1. each poller (GHL form submissions, Stripe events, PlexAi users) picks a record up exactly once
//   2. its cursor moves forward
//   3. a scheduler restart does not reprocess anything
//   4. Redis restarts with nothing lost (AOF), and jobs written while Redis is down are delivered
//      from the outbox once it is back
//
// Real Postgres, Redis (the docker compose `redis` service: this check stops and restarts it, so
// any local dev stack loses Redis for a few seconds), scheduler pollers and outbox relay; the APIs
// are mocks. No workers run, so the jobs the pollers produce stay in Redis where the check can see
// them survive the restart.
//
// Run: npm run check:phase7   (needs `docker compose up postgres redis -d` and migrations; stop `npm run dev` first)
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { disconnectPrisma, getPrisma } from '@plexai-mw/db';
import { QUEUES } from '@plexai-mw/queue';
import { ingestEvent } from '../services/scheduler/src/ingest.js';
import { GhlFeed, PlexaiFeed, StripeFeed, checkLogger, checkoutSession, cleanup, closeServer, listen, mockServer, report, resetPollerCursors, sleep, startStack, waitFor, type Stack } from './lib/harness.js';

const log = checkLogger('phase7-check', 'silent');
const { record, progress, print } = report('Phase 7 check: pollers pick each record up once, cursors move, restarts lose nothing (local, mocked APIs)', 50);
const tag = randomUUID().slice(0, 8);

const forms = new GhlFeed(tag);
const users = new PlexaiFeed(tag);
const payments = new StripeFeed(tag);
const ghl = mockServer(forms.handler);
const plexai = mockServer(users.handler);
const stripe = mockServer(payments.handler);
const polls = (m: { hits: Array<{ path: string }> }, path: string) => m.hits.filter((h) => h.path === path).length;
const compose = (...args: string[]) => execFileSync('docker', ['compose', ...args], { stdio: 'pipe' });

async function main() {
  const prisma = getPrisma();
  const restoreCursors = await resetPollerCursors(prisma);
  const [ghlPort, plexaiPort, stripePort] = await Promise.all([listen(ghl.server), listen(plexai.server), listen(stripe.server)]);
  const urls = { ghl: `http://127.0.0.1:${ghlPort}`, plexai: `http://127.0.0.1:${plexaiPort}`, stripe: `http://127.0.0.1:${stripePort}` };
  const emails = [`phase7-a+${tag}@example.com`, `phase7-b+${tag}@example.com`, `phase7-c+${tag}@example.com`];
  const count = (externalId: string) => prisma.event.count({ where: { externalId } });
  const cursor = async (name: string) => (await prisma.pollerCursor.findUnique({ where: { name } }))?.cursor ?? null;
  const ours = () => prisma.event.count({ where: { externalId: { contains: tag } } });
  /** Wait until every poller has run at least `n` more times. */
  const pollCycles = async (n: number) => {
    const start = [polls(ghl, '/forms/submissions'), polls(stripe, '/events'), polls(plexai, '/users')];
    await waitFor(() => polls(ghl, '/forms/submissions') >= start[0]! + n && polls(stripe, '/events') >= start[1]! + n && polls(plexai, '/users') >= start[2]! + n, 30_000);
  };
  let stack: Stack | undefined;

  try {
    stack = await startStack({ tag, log, urls, run: ['scheduler'] });

    // 1. One new record per source.
    const sub1 = forms.submit({ contactId: `c1_${tag}`, email: emails[0]!, name: 'Seven A', plan: '6_months', language: 'en' });
    const cs = checkoutSession(emails[1]!, true, 'price_check_6m');
    payments.objects.set(cs.id, cs);
    const evt1 = payments.emit('checkout.session.completed', cs);
    const day = new Date(Date.now() - 86_400_000).toISOString();
    const user = users.create(emails[2]!, { name: 'Seven C', language: 'fr', createdAt: day });
    const ids = { ghl: `ghl:submission:${sub1}`, stripe: `stripe:${evt1}`, plexai: `plexai:registered:${user.id}` };
    await waitFor(async () => (await count(ids.ghl)) && (await count(ids.stripe)) && (await count(ids.plexai)), 20_000);
    const firstCursors = { ghl: await cursor('ghl'), stripe: await cursor('stripe'), plexai: await cursor('plexai') };
    await pollCycles(5);
    const once = [await count(ids.ghl), await count(ids.stripe), await count(ids.plexai)];
    record('once: GHL submission -> 1 Event after 5+ polls', once[0] === 1, `${ids.ghl}: ${once[0]}`);
    record('once: Stripe event -> 1 Event after 5+ polls', once[1] === 1, `${ids.stripe}: ${once[1]}`);
    record('once: PlexAi new user -> 1 Event after 5+ polls', once[2] === 1, `${ids.plexai}: ${once[2]}`);
    const jobs = await Promise.all([
      prisma.outbox.count({ where: { queue: QUEUES.plexaiCreateUser.name, sentAt: { not: null }, data: { path: ['email'], equals: emails[0]! } } }),
      stack.queue.queueFor(QUEUES.billingVerifyPayment).getJobCountByTypes('waiting'),
    ]);
    record('once: each Event got its job (outbox -> Redis)', jobs[0] === 1 && jobs[1] >= 1, `plexai.createUser sent once; billing.verifyPayment waiting: ${jobs[1]}`);

    // 2. New records move every cursor forward.
    await sleep(1100); // so the new records are strictly newer (Stripe counts whole seconds)
    const sub2 = forms.submit({ contactId: `c2_${tag}`, email: emails[0]!, name: 'Seven A', plan: '1_year', language: 'en' });
    const evt2 = payments.emit('invoice.paid', { id: `in_${tag}` });
    users.update(user.id, { firstLoginAt: new Date().toISOString(), lastLoginAt: new Date().toISOString() });
    await waitFor(async () => (await count(`ghl:submission:${sub2}`)) && (await count(`stripe:${evt2}`)) && (await count(`plexai:first_login:${user.id}`)), 20_000);
    await pollCycles(1);
    const moved = { ghl: await cursor('ghl'), stripe: await cursor('stripe'), plexai: await cursor('plexai') };
    record('cursor: GHL moved forward', Boolean(moved.ghl && firstCursors.ghl && moved.ghl > firstCursors.ghl), `${firstCursors.ghl} -> ${moved.ghl}`);
    record('cursor: Stripe moved forward', Number(moved.stripe) > Number(firstCursors.stripe), `${firstCursors.stripe} -> ${moved.stripe}`);
    record('cursor: PlexAi moved forward', Boolean(moved.plexai && firstCursors.plexai && moved.plexai > firstCursors.plexai), `${firstCursors.plexai} -> ${moved.plexai}`);

    // 3. Restart the scheduler: it resumes from the stored cursors and reprocesses nothing.
    const before = await ours();
    await stack.stop();
    progress('scheduler stopped; starting it again');
    stack = await startStack({ tag, log, urls, run: ['scheduler'] });
    await pollCycles(3);
    const afterRestart = await ours();
    const sameCursors = (await cursor('ghl')) === moved.ghl && (await cursor('stripe')) === moved.stripe && (await cursor('plexai')) === moved.plexai;
    record('restart: nothing reprocessed', afterRestart === before && sameCursors, `${before} Events before, ${afterRestart} after 3+ polls; cursors unchanged`);
    const sub3 = forms.submit({ contactId: `c3_${tag}`, email: emails[0]!, name: 'Seven A', plan: '1_year', language: 'en' });
    const newOne = await waitFor(() => count(`ghl:submission:${sub3}`), 15_000);
    record('restart: new records still picked up', newOne === 1 && (await ours()) === before + 1, `+1 Event (${sub3})`);

    // 4a. Redis restart: queued jobs and the repeatable-job schedules survive (AOF).
    const verify = stack.queue.queueFor(QUEUES.billingVerifyPayment);
    const waitingIds = (await verify.getJobs(['waiting'])).map((j) => j.id).sort();
    const schedulers = (await stack.queue.queueFor(QUEUES.schedulerPollGhl).getJobSchedulers()).map((s) => s.key);
    await sleep(1500); // AOF fsyncs every second
    progress('restarting the Redis container');
    compose('restart', 'redis');
    await waitFor(async () => (await stack!.queue.redis.ping().catch(() => '')) === 'PONG', 30_000);
    const waitingAfter = (await verify.getJobs(['waiting'])).map((j) => j.id).sort();
    const schedulersAfter = (await stack.queue.queueFor(QUEUES.schedulerPollGhl).getJobSchedulers()).map((s) => s.key);
    record('redis restart: queued jobs kept', waitingIds.length > 0 && JSON.stringify(waitingAfter) === JSON.stringify(waitingIds), `${waitingAfter.length}/${waitingIds.length} waiting billing.verifyPayment jobs`);
    record('redis restart: schedules kept', schedulersAfter.includes('poll-ghl') && JSON.stringify(schedulersAfter) === JSON.stringify(schedulers), schedulersAfter.join(', '));
    const sub4 = forms.submit({ contactId: `c4_${tag}`, email: emails[0]!, name: 'Seven A', plan: '1_year', language: 'en' });
    const resumed = await waitFor(() => count(`ghl:submission:${sub4}`), 30_000);
    record('redis restart: pollers resume on their own', resumed === 1, resumed ? `${sub4} fetched after the restart` : 'no poll after restart');

    // 4b. Redis DOWN: a poller's write still commits (Event + job in the outbox, Postgres only);
    //     the relay delivers the job when Redis is back.
    progress('stopping Redis; writing an event while it is down');
    compose('stop', 'redis');
    const offline = await ingestEvent(stack.schedulerDeps!, {
      source: 'stripe',
      externalId: `stripe:evt_${tag}_offline`,
      type: 'invoice.paid',
      payload: { id: `evt_${tag}_offline`, object: 'event', type: 'invoice.paid', created: Math.floor(Date.now() / 1000), data: { object: { id: `in_${tag}_off` } } },
      job: { queue: QUEUES.billingVerifyPayment, data: (eventId) => ({ eventId }) },
    });
    await sleep(1500);
    const row = await prisma.outbox.findFirst({ where: { data: { path: ['eventId'], equals: offline.eventId } } });
    record('redis down: Event + job committed to Postgres', Boolean(row) && row!.sentAt === null, row ? `outbox row ${row.id} waiting (attempts ${row.attempts})` : 'no outbox row');
    compose('start', 'redis');
    progress('Redis started again; waiting for the relay');
    const delivered = await waitFor(async () => (await prisma.outbox.findUnique({ where: { id: row!.id } }))?.sentAt, 30_000, 500);
    const job = delivered ? await verify.getJob(row!.id) : undefined;
    record('redis back: outbox delivered the job', Boolean(delivered && job), job ? `job ${job.id} in billing.verifyPayment (${await job.getState()})` : 'not delivered');
  } finally {
    // Make sure Redis is up for whatever runs next.
    try {
      compose('start', 'redis');
    } catch {
      /* already running */
    }
    await stack?.stop().catch(() => undefined);
    await cleanup(prisma, tag, emails);
    await restoreCursors();
    await Promise.all([closeServer(ghl.server), closeServer(plexai.server), closeServer(stripe.server)]);
    await disconnectPrisma();
    print();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
