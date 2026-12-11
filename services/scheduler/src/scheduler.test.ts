import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { GhlFormSubmission, PlexaiUserRecord, StripeEvent } from '@plexai-mw/clients';
import { disconnectPrisma, getPrisma } from '@plexai-mw/db';
import { createLogger } from '@plexai-mw/logger';
import { QueueClient } from '@plexai-mw/queue';
import { loadSchedulerConfig } from './config.js';
import { pollStart } from './cursor.js';
import { settingsFrom, type SchedulerDeps, type SchedulerSettings } from './deps.js';
import { crossedThreshold, inactivityCheck } from './jobs/inactivity.js';
import { reconcile } from './jobs/reconcile.js';
import { pollGhl } from './pollers/ghl.js';
import { submissionToEvent } from './pollers/ghlForm.js';
import { pollPlexai } from './pollers/plexai.js';
import { diffUser, type UserSnapshot } from './pollers/plexaiDiff.js';
import { pollStripe } from './pollers/stripe.js';
import { schedulesFrom } from './worker.js';

const log = createLogger('scheduler-test', { level: 'silent' });
const env = {
  DATABASE_URL: 'postgres://u@localhost/db',
  REDIS_URL: 'redis://localhost:6379',
  GHL_LOCATION_ID: 'loc',
  GHL_PRIVATE_INTEGRATION_TOKEN: 'tok',
  PLEXAI_API_BASE_URL: 'https://plexai.test',
  PLEXAI_API_KEY: 'k',
  STRIPE_SECRET_KEY: 'sk_test',
};
const settings: SchedulerSettings = settingsFrom(loadSchedulerConfig(env));

describe('scheduler units', () => {
  it('defaults: GHL and Stripe every minute, PlexAi every 5 min, expiry hourly, inactivity daily, reconcile hourly', () => {
    const s = Object.fromEntries(schedulesFrom(loadSchedulerConfig(env)).map((x) => [x.id, x.when]));
    expect(s).toEqual({
      'poll-ghl': { everyMs: 60_000 },
      'poll-stripe': { everyMs: 60_000 },
      'poll-plexai': { everyMs: 300_000 },
      'inactivity-check': { pattern: '0 6 * * *', tz: 'UTC' },
      reconcile: { pattern: '15 * * * *', tz: 'UTC' },
      'expiry-sweep': { pattern: '0 * * * *', tz: 'UTC' },
    });
    expect(settings.inactivityThresholds).toEqual([7, 14, 30]);
  });

  it('starts a poll at cursor minus overlap, or the initial lookback', () => {
    const now = new Date('2026-12-11T12:00:00Z');
    expect(pollStart(new Date('2026-12-11T11:00:00Z'), now, 120, 24).toISOString()).toBe('2026-12-11T10:58:00.000Z');
    expect(pollStart(null, now, 120, 24).toISOString()).toBe('2026-12-10T12:00:00.000Z');
  });

  it('maps a GHL submission, normalising plan and language labels', () => {
    const sub: GhlFormSubmission = {
      id: 's1',
      contactId: 'c1',
      createdAt: '2026-12-11T10:00:00Z',
      email: ' Jane@Example.com ',
      others: { first_name: 'Jane', last_name: 'Doe', phone: '+15145550000', selected_plan: '6 Months', language: 'Français' },
    };
    expect(submissionToEvent(sub, settings.ghlForm)).toEqual({
      ok: true,
      event: { type: 'form.submitted', contactId: 'c1', email: 'jane@example.com', name: 'Jane Doe', phone: '+15145550000', selectedPlan: '6_months', language: 'fr' },
    });
  });

  it('rejects an unusable submission naming fields, never values', () => {
    const r = submissionToEvent({ id: 's2', createdAt: '2026-12-11T10:00:00Z', email: 'secret@example.com', others: { selected_plan: 'lifetime' } }, settings.ghlForm);
    expect(r).toEqual({ ok: false, problems: ['contactId missing or invalid', 'selected_plan missing or invalid'] });
  });

  const user = (o: Partial<PlexaiUserRecord> = {}): PlexaiUserRecord => ({
    id: 'u1',
    email: 'u1@example.com',
    name: 'U One',
    language: 'fr',
    status: 'active',
    plan: '1_year',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-12-11T10:00:00Z',
    ...o,
  });
  const snap = (o: Partial<UserSnapshot> = {}): UserSnapshot => ({ status: 'active', plan: '1_year', planEndsAt: null, firstLoginAt: null, lastLoginAt: null, deletedAt: null, ...o });
  const types = (r: ReturnType<typeof diffUser>) => r.events.map((e) => e.type);

  it('derives registered / first_login only once, and not for users the middleware created', () => {
    expect(types(diffUser(null, user(), { linked: false, ownPlanEnd: false }))).toEqual(['user.registered']);
    expect(types(diffUser(null, user(), { linked: true, ownPlanEnd: false }))).toEqual([]);
    const login = user({ firstLoginAt: '2026-12-11T09:00:00Z' });
    expect(types(diffUser(snap(), login, { linked: true, ownPlanEnd: false }))).toEqual(['user.first_login']);
    expect(types(diffUser(snap({ firstLoginAt: new Date('2026-12-11T09:00:00Z') }), login, { linked: true, ownPlanEnd: false }))).toEqual([]);
  });

  it('derives renewed (unless the middleware set the date), expired and cancelled, with stable ids', () => {
    const prev = snap({ planEndsAt: new Date('2027-01-01T00:00:00Z') });
    const renewed = user({ planEndsAt: '2028-01-01T00:00:00Z' });
    const r = diffUser(prev, renewed, { linked: true, ownPlanEnd: false });
    expect(r.events).toEqual([
      { id: 'plexai:renewed:u1:2028-01-01T00:00:00.000Z', type: 'plan.renewed', occurredAt: renewed.updatedAt, data: { userId: 'u1', plan: '1_year', endsAt: '2028-01-01T00:00:00Z' } },
    ]);
    expect(types(diffUser(prev, renewed, { linked: true, ownPlanEnd: true }))).toEqual([]);
    expect(types(diffUser(snap(), user({ status: 'expired' }), { linked: true, ownPlanEnd: false }))).toEqual(['plan.expired']);
    expect(types(diffUser(snap(), user({ status: 'cancelled' }), { linked: true, ownPlanEnd: false }))).toEqual(['plan.cancelled']);
    expect(types(diffUser(snap({ status: 'expired' }), user({ status: 'expired' }), { linked: true, ownPlanEnd: false }))).toEqual([]);
  });

  it('a deleted user produces no event; an expiry without a known plan is skipped and reported', () => {
    expect(diffUser(snap(), user({ status: 'expired', deletedAt: '2026-12-11T10:00:00Z' }), { linked: true, ownPlanEnd: false }).events).toEqual([]);
    const r = diffUser(snap({ plan: null }), user({ status: 'expired', plan: null }), { linked: true, ownPlanEnd: false });
    expect(r.events).toEqual([]);
    expect(r.skipped).toEqual(['plan.expired: data.plan']);
  });

  it('picks the largest inactivity threshold reached', () => {
    expect(crossedThreshold(6, [7, 14, 30])).toBeNull();
    expect(crossedThreshold(15, [7, 14, 30])).toBe(14);
    expect(crossedThreshold(400, [7, 14, 30])).toBe(30);
  });
});

describe.skipIf(!process.env.DATABASE_URL || !process.env.REDIS_URL)('scheduler pollers (against Postgres + Redis)', () => {
  const prisma = getPrisma();
  const tag = randomUUID().slice(0, 8);
  const prefix = `test-${tag}`;
  let queue: QueueClient;
  let clock = new Date('2026-12-11T12:00:00Z');
  const submissions: GhlFormSubmission[] = [];
  const stripeEvents: StripeEvent[] = [];
  const users: PlexaiUserRecord[] = [];
  const sessions: Array<{ id: string; created: number; status: string; payment_status: string }> = [];
  const calls: string[] = [];
  let deps: SchedulerDeps;
  const saved = new Map<string, unknown>();

  beforeAll(async () => {
    queue = new QueueClient({ redisUrl: process.env.REDIS_URL!, logger: log, prefix });
    await queue.start();
    // Pollers share one cursor row each: keep the dev database's rows and restore them after.
    for (const row of await prisma.pollerCursor.findMany()) saved.set(row.name, row);
    await prisma.pollerCursor.deleteMany();
    deps = {
      prisma,
      queue,
      settings,
      now: () => clock,
      ghl: { listFormSubmissions: async ({ from }) => (calls.push(`ghl ${from.toISOString()}`), submissions.filter((s) => new Date(s.createdAt) >= new Date(from.toISOString().slice(0, 10)))) },
      stripe: {
        listEventsSince: async (_types, since) => (calls.push(`stripe ${since}`), stripeEvents.filter((e) => e.created >= since)),
        listCompletedCheckoutSessionsSince: async () => sessions,
      },
      plexai: { listUsersUpdatedSince: async (since) => (calls.push(`plexai ${since.toISOString()}`), users.filter((u) => new Date(u.updatedAt) >= since)) },
    };
  });

  afterAll(async () => {
    const events = await prisma.event.findMany({ where: { externalId: { contains: tag } }, select: { id: true } });
    for (const e of events) await prisma.outbox.deleteMany({ where: { data: { path: ['eventId'], equals: e.id } } });
    await prisma.event.deleteMany({ where: { externalId: { contains: tag } } });
    await prisma.plexaiUserSnapshot.deleteMany({ where: { plexaiUserId: { contains: tag } } });
    await prisma.pollerCursor.deleteMany();
    for (const row of saved.values()) await prisma.pollerCursor.create({ data: row as never });
    for (const key of await queue.redis.keys(`${prefix}:*`)) await queue.redis.del(key);
    await queue.stop({ graceful: false });
    await disconnectPrisma();
  });

  const outboxFor = async (externalId: string) => {
    const e = await prisma.event.findUniqueOrThrow({ where: { externalId } });
    const rows = await prisma.outbox.findMany({ where: { data: { path: ['eventId'], equals: e.id } } });
    return { event: e, jobs: rows.map((r) => ({ queue: r.queue, data: r.data })) };
  };

  it('poll-ghl: stores each submission once, with its createUser job, and moves the cursor', async () => {
    submissions.push(
      { id: `s1-${tag}`, contactId: 'c1', createdAt: '2026-12-11T11:58:30Z', email: `a-${tag}@example.com`, others: { full_name: 'Ann', selected_plan: '1_year' } },
      { id: `s2-${tag}`, contactId: 'c2', createdAt: '2026-12-11T11:59:00Z', email: `b-${tag}@example.com`, others: { selected_plan: 'nope' } },
    );
    const first = await pollGhl(deps, log);
    expect(first).toMatchObject({ fetched: 2, ingested: 2, cursor: '2026-12-11T11:59:00.000Z' });

    const ok = await outboxFor(`ghl:submission:s1-${tag}`);
    expect(ok.event).toMatchObject({ source: 'ghl', type: 'form.submitted', status: 'pending' });
    expect(ok.jobs).toEqual([{ queue: 'plexai.createUser', data: { eventId: ok.event.id, email: `a-${tag}@example.com`, name: 'Ann', phone: null, language: 'en', ghlContactId: 'c1' } }]);
    const bad = await outboxFor(`ghl:submission:s2-${tag}`);
    expect(bad.event).toMatchObject({ type: 'form.invalid', status: 'failed', lastError: 'Form submission not usable: selected_plan missing or invalid' });
    expect(bad.jobs).toEqual([]);

    // Next run: starts at cursor - overlap, sees the same items again and stores nothing new.
    clock = new Date('2026-12-11T12:01:00Z');
    calls.length = 0;
    expect(await pollGhl(deps, log)).toMatchObject({ fetched: 2, ingested: 0, cursor: '2026-12-11T11:59:00.000Z' });
    expect(calls).toEqual(['ghl 2026-12-11T11:57:00.000Z']);
    expect(await prisma.pollerCursor.findUnique({ where: { name: 'ghl' } })).toMatchObject({ lastError: null, lastIngested: 0 });
  });

  it('poll-stripe: oldest first, once each, cursor in unix seconds; a failing run keeps the cursor', async () => {
    const base = Math.floor(clock.getTime() / 1000);
    stripeEvents.push(
      { id: `evt_a_${tag}`, type: 'checkout.session.completed', created: base - 30, data: { object: { id: `cs_a_${tag}` } } },
      { id: `evt_b_${tag}`, type: 'invoice.paid', created: base - 10, data: { object: { id: `in_b_${tag}` } } },
    );
    expect(await pollStripe(deps, log)).toMatchObject({ ingested: 2, cursor: String(base - 10) });
    const { event, jobs } = await outboxFor(`stripe:evt_b_${tag}`);
    expect(jobs).toEqual([{ queue: 'billing.verifyPayment', data: { eventId: event.id } }]);
    expect(await pollStripe(deps, log)).toMatchObject({ ingested: 0, cursor: String(base - 10) });

    const broken = { ...deps, stripe: { ...deps.stripe, listEventsSince: async () => Promise.reject(new Error('stripe GET /events failed (503)')) } };
    await expect(pollStripe(broken, log)).rejects.toThrow('503');
    expect(await prisma.pollerCursor.findUnique({ where: { name: 'stripe' } })).toMatchObject({ cursor: String(base - 10), lastError: 'Error: stripe GET /events failed (503)' });
  });

  it('poll-plexai: diffs against the snapshot; a re-read never duplicates events', async () => {
    const id = `u-${tag}`;
    users.push({ id, email: `u-${tag}@example.com`, name: 'Pat', language: 'fr', status: 'active', plan: '1_year', planEndsAt: '2027-01-01T00:00:00Z', createdAt: '2026-12-11T11:00:00Z', updatedAt: '2026-12-11T11:00:00Z' });
    expect(await pollPlexai(deps, log)).toMatchObject({ fetched: 1, ingested: 1, cursor: '2026-12-11T11:00:00.000Z' });
    expect((await outboxFor(`plexai:registered:${id}`)).jobs[0]).toMatchObject({ queue: 'ghl.handlePlexaiEvent' });

    // The user logs in and renews: one run, two events; the next run re-reads and adds nothing.
    users[0] = { ...users[0], firstLoginAt: '2026-12-11T11:30:00Z', lastLoginAt: '2026-12-11T11:30:00Z', planEndsAt: '2028-01-01T00:00:00Z', updatedAt: '2026-12-11T11:31:00Z' };
    expect(await pollPlexai(deps, log)).toMatchObject({ ingested: 2, cursor: '2026-12-11T11:31:00.000Z' });
    expect(await pollPlexai(deps, log)).toMatchObject({ ingested: 0 });
    const types = (await prisma.event.findMany({ where: { externalId: { contains: id } }, orderBy: { createdAt: 'asc' } })).map((e) => e.type);
    expect(types).toEqual(['user.registered', 'user.first_login', 'plan.renewed']);
    expect(await prisma.plexaiUserSnapshot.findUnique({ where: { plexaiUserId: id } })).toMatchObject({ planEndsAt: new Date('2028-01-01T00:00:00Z'), lastLoginAt: new Date('2026-12-11T11:30:00Z') });
  });

  it('poll-plexai: a brand-new unlinked user is re-checked later, not reported while createUser may still link it', async () => {
    const id = `fresh-${tag}`;
    users.push({ id, email: `fresh-${tag}@example.com`, name: 'New', createdAt: '2026-12-11T12:00:30Z', updatedAt: '2026-12-11T12:00:30Z' });
    const before = await prisma.pollerCursor.findUniqueOrThrow({ where: { name: 'plexai' } });
    const r = await pollPlexai(deps, log); // clock 12:01: the user is 30 s old
    expect(r.ingested).toBe(0);
    expect(r.cursor! < '2026-12-11T12:00:30.000Z').toBe(true);
    expect(before.cursor! <= r.cursor!).toBe(true);
    expect(await prisma.plexaiUserSnapshot.findUnique({ where: { plexaiUserId: id } })).toBeNull();

    // Linked meanwhile (it was a GHL signup): no registration event, ever.
    await prisma.contactMap.create({ data: { email: `fresh-${tag}@example.com`, plexaiUserId: id } });
    clock = new Date('2026-12-11T12:05:00Z');
    expect(await pollPlexai(deps, log)).toMatchObject({ ingested: 0, cursor: '2026-12-11T12:00:30.000Z' });
    expect(await prisma.event.count({ where: { externalId: `plexai:registered:${id}` } })).toBe(0);
    await prisma.contactMap.deleteMany({ where: { email: `fresh-${tag}@example.com` } });
  });

  it('inactivity-check: one user.inactive per threshold per absence', async () => {
    const id = `u-${tag}`;
    clock = new Date('2026-12-26T12:00:00Z'); // 15 days after the last login
    expect(await inactivityCheck(deps, log)).toMatchObject({ ingested: 1 });
    const { event } = await outboxFor(`plexai:inactive:${id}:14:2026-12-11T11:30:00.000Z`);
    expect(event.payload).toMatchObject({ type: 'user.inactive', data: { userId: id, days: 14 } });
    expect(await inactivityCheck(deps, log)).toMatchObject({ ingested: 0 });
  });

  it('reconcile: recovers a paid checkout the poller never saw, and flags stale pollers', async () => {
    sessions.push(
      { id: `cs_a_${tag}`, created: 1, status: 'complete', payment_status: 'paid' }, // already an Event
      { id: `cs_missed_${tag}`, created: 2, status: 'complete', payment_status: 'paid' },
      { id: `cs_unpaid_${tag}`, created: 3, status: 'complete', payment_status: 'unpaid' },
    );
    const report = await reconcile(deps, log);
    expect(report).toMatchObject({ missedCheckouts: 1, stuckOutbox: expect.any(Number) });
    // The clock moved 15 days on: every poller looks stale.
    expect(report.stalePollers).toEqual(['ghl', 'stripe', 'plexai']);
    const { event, jobs } = await outboxFor(`stripe:evt_reconcile_cs_missed_${tag}`);
    expect(event.payload).toMatchObject({ type: 'checkout.session.completed', data: { object: { id: `cs_missed_${tag}` } } });
    expect(jobs).toEqual([{ queue: 'billing.verifyPayment', data: { eventId: event.id } }]);
    expect((await reconcile(deps, log)).missedCheckouts).toBe(0);
  });
});
