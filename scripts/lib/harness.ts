// Shared plumbing for the local "Done when" checks (scripts/phase*-check.ts).
//
// Runs the real services in one process: scheduler (pollers + outbox relay), plexai-sync,
// ghl-sync, billing, notification, each with its own queue client, on real Postgres and Redis.
// Only the external APIs are mocks: small HTTP servers that serve the endpoints the pollers read
// (GHL form submissions, Stripe events, PlexAi users updated since) and record every call.
//
// Isolation: every check uses its own Redis key prefix (deleted at the end) and tags every id it
// creates, so it never touches the dev services' queues and can clean up its rows. The pollers'
// cursor rows are shared with a local dev stack, so they are saved first and restored at the end.
// Stop `npm run dev` before running a check: its outbox relays would race the check's relay.
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { GhlClient, PlexaiClient, StripeClient } from '@plexai-mw/clients';
import { baseEnv, loadConfig } from '@plexai-mw/config';
import { GHL_STAGES } from '@plexai-mw/contracts';
import { getPrisma, prismaEventStatusStore, prismaOutboxStore, type PollerCursor, type PrismaClient } from '@plexai-mw/db';
import { createLogger, type Logger } from '@plexai-mw/logger';
import { OutboxRelay, QUEUES, QueueClient, type MonitoringOptions } from '@plexai-mw/queue';
import { StripeProvider } from '../../services/billing/src/providers/stripe.js';
import { startBilling } from '../../services/billing/src/worker.js';
import { TokenBucket } from '../../services/ghl-sync/src/rateLimiter.js';
import { StageResolver } from '../../services/ghl-sync/src/stages.js';
import { startGhlSync } from '../../services/ghl-sync/src/worker.js';
import { SlackChannel } from '../../services/notification/src/channels/slack.js';
import { startNotification } from '../../services/notification/src/worker.js';
import { startPlexaiSync } from '../../services/plexai-sync/src/worker.js';
import type { SchedulerDeps, SchedulerSettings } from '../../services/scheduler/src/deps.js';
import { startScheduler } from '../../services/scheduler/src/worker.js';

export const env = loadConfig(baseEnv);
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function checkLogger(name: string, level = 'warn'): Logger {
  return createLogger(name, { level: (process.env.CHECK_LOG_LEVEL ?? level) as 'warn' });
}

export async function waitFor<T>(fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, timeoutMs = 30_000, intervalMs = 250): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await sleep(intervalMs);
  }
  return undefined;
}

// --- report -------------------------------------------------------------------------------------

export function report(title: string, width = 50) {
  const results: Array<{ check: string; ok: boolean; detail: string }> = [];
  return {
    record: (check: string, ok: boolean, detail: string) => void results.push({ check, ok, detail }),
    progress: (msg: string) => console.log(`  … ${msg}`),
    print() {
      const ok = results.length > 0 && results.every((r) => r.ok);
      console.log(`\n${title}\n`);
      for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.check.padEnd(width)} ${r.detail}`);
      console.log(ok ? '\nRESULT: PASS\n' : '\nRESULT: FAIL\n');
      process.exitCode = ok ? 0 : 1;
    },
  };
}

// --- mock HTTP servers --------------------------------------------------------------------------

export interface Hit {
  method: string;
  /** Path without the query string. */
  path: string;
  query: URLSearchParams;
  auth: boolean;
  version?: string;
  idempotencyKey?: string;
  body: any;
  status: number;
}
export type Reply = { status: number; body?: unknown; headers?: Record<string, string> };
export type Handler = (req: { method: string; path: string; query: URLSearchParams; body: any }) => Reply | undefined;

async function readJson(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : undefined;
}

/** A mock API: `handlers` are tried in order; the first reply wins (404 if none). */
export function mockServer(...handlers: Handler[]) {
  const hits: Hit[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://mock');
    const body = await readJson(req);
    const input = { method: req.method ?? 'GET', path: url.pathname, query: url.searchParams, body };
    let out: Reply | undefined;
    for (const h of handlers) if ((out = h(input))) break;
    out ??= { status: 404, body: { error: { code: 'not_found', message: url.pathname } } };
    hits.push({
      ...input,
      auth: /^Bearer .+/.test(req.headers.authorization ?? ''),
      version: req.headers.version as string | undefined,
      idempotencyKey: req.headers['idempotency-key'] as string | undefined,
      status: out.status,
    });
    res.writeHead(out.status, { 'content-type': 'application/json', ...out.headers });
    res.end(out.body === undefined ? '' : JSON.stringify(out.body));
  });
  return { server, hits };
}

export async function listen(server: Server, port = 0): Promise<number> {
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  return (server.address() as AddressInfo).port;
}

export async function closeServer(server: Server) {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
}

// --- GHL mock: form submissions (polled) + the contact/tag/pipeline calls ghl-sync makes ---------

export class GhlFeed {
  readonly submissions: Array<Record<string, any>> = [];
  private n = 0;
  constructor(private readonly tag: string) {}

  /** A form submission, as GHL would list it. Returns its id. */
  submit(f: { contactId: string; email: string; name: string; plan: string; language: string; phone?: string }): string {
    const id = `sub_${this.tag}_${++this.n}`;
    this.submissions.push({
      id,
      contactId: f.contactId,
      formId: 'form_check',
      createdAt: new Date().toISOString(),
      name: f.name,
      email: f.email,
      others: { phone: f.phone, selected_plan: f.plan, language: f.language },
    });
    return id;
  }

  /** GET /forms/submissions?startAt&endAt (days, inclusive). */
  readonly handler: Handler = ({ method, path, query }) => {
    if (method !== 'GET' || path !== '/forms/submissions') return undefined;
    const from = query.get('startAt') ?? '0000-00-00';
    const to = query.get('endAt') ?? '9999-99-99';
    const submissions = this.submissions.filter((s) => s.createdAt.slice(0, 10) >= from && s.createdAt.slice(0, 10) <= to).reverse();
    return { status: 200, body: { submissions, meta: { total: submissions.length, currentPage: 1, nextPage: null } } };
  };
}

/** The contact / tag / field / pipeline endpoints ghl-sync calls. Stages named as in GHL_STAGES. */
export const ghlContactsApi: Handler = ({ method, path }) => {
  if (/^\/contacts\/[^/]+\/tags$/.test(path)) return { status: method === 'POST' ? 201 : 200, body: { tags: [] } };
  if (method === 'PUT' && /^\/contacts\/[^/]+$/.test(path)) return { status: 200, body: { contact: {} } };
  if (method === 'POST' && path === '/contacts/upsert') return { status: 200, body: { new: true, contact: { id: `c_${randomUUID().slice(0, 8)}` } } };
  if (method === 'GET' && path === '/opportunities/pipelines')
    return { status: 200, body: { pipelines: [{ id: 'p_check', name: 'PlexAi', stages: Object.values(GHL_STAGES).map((name) => ({ id: `s_${name}`, name })) }] } };
  if (method === 'POST' && path === '/opportunities/upsert') return { status: 200, body: { new: true, opportunity: { id: 'o_1' } } };
  return undefined;
};

// --- PlexAi mock: users (created by plexai-sync, listed by the poller) ---------------------------

export interface MockUser {
  id: string;
  email: string;
  name: string | null;
  language: string | null;
  status: string;
  plan: string | null;
  planEndsAt: string | null;
  createdAt: string;
  firstLoginAt: string | null;
  lastLoginAt: string | null;
  updatedAt: string;
  deletedAt: string | null;
}

export class PlexaiFeed {
  readonly users = new Map<string, MockUser>();
  constructor(private readonly tag: string) {}

  idFor(email: string): string | undefined {
    return [...this.users.values()].find((u) => u.email === email)?.id;
  }

  /** Change a user the way PlexAi would (bumps updatedAt, so the poller sees it). */
  update(id: string, change: Partial<MockUser>): MockUser {
    const u = { ...this.users.get(id)!, ...change, updatedAt: new Date().toISOString() };
    this.users.set(id, u);
    return u;
  }

  create(email: string, extra: Partial<MockUser> = {}): MockUser {
    const now = new Date().toISOString();
    const u: MockUser = {
      id: `usr_${this.tag}_${randomUUID().slice(0, 6)}`,
      email,
      name: null,
      language: null,
      status: 'pending_payment',
      plan: null,
      planEndsAt: null,
      createdAt: now,
      firstLoginAt: null,
      lastLoginAt: null,
      updatedAt: now,
      deletedAt: null,
      ...extra,
    };
    this.users.set(u.id, u);
    return u;
  }

  /** POST /users, POST /users/:id/plan, PATCH /users/:id/status, GET /users?updated_since | ?email. */
  readonly handler: Handler = ({ method, path, query, body }) => {
    if (method === 'GET' && path === '/users' && query.has('updated_since')) {
      const since = query.get('updated_since')!;
      const data = [...this.users.values()].filter((u) => u.updatedAt >= since).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id));
      return { status: 200, body: { data, nextCursor: null } };
    }
    if (method === 'GET' && path === '/users' && query.has('email')) {
      const id = this.idFor(query.get('email')!);
      return id ? { status: 200, body: this.users.get(id) } : { status: 404, body: { error: { code: 'not_found', message: 'no user' } } };
    }
    if (method === 'POST' && path === '/users') {
      const existing = this.idFor(body.email);
      if (existing) return { status: 409, body: { error: { code: 'user_exists', message: 'exists' }, id: existing } };
      const u = this.create(body.email, { name: body.name ?? null, language: body.language ?? null });
      return { status: 201, body: { id: u.id, email: u.email, status: u.status } };
    }
    const plan = path.match(/^\/users\/([^/]+)\/plan$/);
    if (method === 'POST' && plan && this.users.has(plan[1]!)) {
      const u = this.update(plan[1]!, { status: 'active', plan: body.plan, planEndsAt: body.endsAt });
      return { status: 200, body: { id: u.id, email: u.email, status: u.status, plan: u.plan, startsAt: body.startsAt, endsAt: u.planEndsAt } };
    }
    const status = path.match(/^\/users\/([^/]+)\/status$/);
    if (method === 'PATCH' && status && this.users.has(status[1]!)) {
      const next = body.action === 'expire' ? 'expired' : body.action === 'suspend' ? 'suspended' : 'active';
      const u = this.update(status[1]!, { status: next });
      return { status: 200, body: { id: u.id, email: u.email, status: u.status } };
    }
    return undefined;
  };
}

// --- Stripe mock: Events API (polled) + objects billing re-fetches ------------------------------

export class StripeFeed {
  readonly events: Array<{ id: string; object: 'event'; type: string; created: number; data: { object: Record<string, unknown> } }> = [];
  readonly objects = new Map<string, Record<string, any>>();
  constructor(private readonly tag: string) {}

  /** An event as the Events API lists it; `body` is what the event says (billing must not trust it). */
  emit(type: string, body: { id: string } & Record<string, unknown>, createdSec = Math.floor(Date.now() / 1000)): string {
    const id = `evt_${this.tag}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    this.events.push({ id, object: 'event', type, created: createdSec, data: { object: body } });
    return id;
  }

  readonly handler: Handler = ({ method, path, query }) => {
    if (method !== 'GET') return undefined;
    if (path === '/events') {
      const types = query.getAll('types[]');
      const gte = Number(query.get('created[gte]') ?? 0);
      const data = this.events.filter((e) => e.created >= gte && (!types.length || types.includes(e.type))).sort((a, b) => b.created - a.created);
      return { status: 200, body: { object: 'list', data, has_more: false } };
    }
    if (path === '/checkout/sessions') {
      const gte = Number(query.get('created[gte]') ?? 0);
      const data = [...this.objects.values()].filter((o) => o.object === 'checkout.session' && o.status === 'complete' && (o.created ?? 0) >= gte);
      return { status: 200, body: { object: 'list', data, has_more: false } };
    }
    const obj = this.objects.get(path.split('/').pop()!);
    return obj ? { status: 200, body: obj } : { status: 404, body: { error: { message: `No such object: ${path}` } } };
  };
}

export function checkoutSession(email: string, paid: boolean, price: string, createdSec = Math.floor(Date.now() / 1000)) {
  return {
    id: `cs_check_${randomUUID().slice(0, 8)}`,
    object: 'checkout.session',
    created: createdSec,
    mode: 'payment',
    status: paid ? 'complete' : 'open',
    payment_status: paid ? 'paid' : 'unpaid',
    amount_total: 49900,
    currency: 'cad',
    customer_details: { email },
    metadata: { email },
    payment_intent: `pi_check_${randomUUID().slice(0, 8)}`,
    subscription: null,
    invoice: null,
    line_items: { data: [{ price: { id: price } }] },
  };
}

// --- the stack ----------------------------------------------------------------------------------

export const CHECK_PRICES = { price_check_6m: '6_months', price_check_1y: '1_year' } as const;

export interface StackOptions {
  /** Short unique tag: Redis prefix + part of every id the check creates. */
  tag: string;
  log: Logger;
  urls: { ghl?: string; plexai?: string; stripe?: string; slack?: string };
  run: Array<'scheduler' | 'plexai-sync' | 'ghl-sync' | 'billing' | 'notification'>;
  /** How often the pollers run (production: 60 s / 60 s / 300 s). Default 1 s. */
  pollEveryMs?: number;
  /** Which pollers run. Default: every one whose API has a URL. */
  pollers?: Array<'ghl' | 'stripe' | 'plexai'>;
  /** Alert throttle (production default 600 s). Default 1 s so checks can re-run back to back. */
  alertThrottleSeconds?: number;
  plexaiTimeoutMs?: number;
  settings?: Partial<SchedulerSettings>;
}

export interface Stack {
  prisma: PrismaClient;
  prefix: string;
  /** A client on the check's prefix for publishing / inspecting (no workers, no monitoring). */
  queue: QueueClient;
  schedulerDeps?: SchedulerDeps;
  /** Stop the workers, pollers and relay (keeps data; `cleanup` removes it). */
  stop(): Promise<void>;
}

/** Save the shared poller cursors and start the check's pollers from scratch. */
export async function resetPollerCursors(prisma: PrismaClient): Promise<() => Promise<void>> {
  const saved = await prisma.pollerCursor.findMany();
  await prisma.pollerCursor.deleteMany();
  return async () => {
    await prisma.pollerCursor.deleteMany();
    for (const row of saved as PollerCursor[]) await prisma.pollerCursor.create({ data: row });
  };
}

export async function startStack(o: StackOptions): Promise<Stack> {
  const prisma = getPrisma();
  const prefix = `check-${o.tag}`;
  const monitoring: MonitoringOptions = { events: prismaEventStatusStore(prisma), alerts: { throttleSeconds: o.alertThrottleSeconds ?? 1 } };
  const client = (m?: MonitoringOptions) => new QueueClient({ redisUrl: env.REDIS_URL, logger: o.log, prefix, monitoring: m });
  const queue = client();
  await queue.start();
  const clients: QueueClient[] = [queue];
  const relays: OutboxRelay[] = [];
  let schedulerDeps: SchedulerDeps | undefined;

  const ghl = o.urls.ghl
    ? new GhlClient({ baseUrl: o.urls.ghl, locationId: 'loc_check', token: () => 'check-token', beforeRequest: (() => { const b = new TokenBucket({ capacity: 80, windowMs: 10_000 }); return () => b.take(); })() })
    : undefined;
  const plexai = o.urls.plexai ? new PlexaiClient({ baseUrl: o.urls.plexai, apiKey: 'check-key', timeoutMs: o.plexaiTimeoutMs }) : undefined;
  const stripe = o.urls.stripe ? new StripeClient({ secretKey: 'sk_test_check', baseUrl: o.urls.stripe }) : undefined;

  for (const service of o.run) {
    if (service === 'scheduler') {
      const q = client({ alerts: monitoring.alerts });
      await q.start();
      clients.push(q);
      // The scheduler service runs the outbox relay (a fast one here).
      const relay = new OutboxRelay({ store: prismaOutboxStore(prisma), queue: q, logger: o.log, intervalMs: 200 });
      relay.start();
      relays.push(relay);
      const none = async () => Promise.reject(new Error('not mocked in this check'));
      schedulerDeps = {
        prisma,
        queue: q,
        ghl: ghl ?? { listFormSubmissions: none },
        stripe: stripe ?? { listEventsSince: none, listCompletedCheckoutSessionsSince: none },
        plexai: plexai ?? { listUsersUpdatedSince: none },
        settings: {
          overlapSeconds: 120,
          initialLookbackHours: 1,
          intervals: { ghl: 60, stripe: 60, plexai: 300 },
          ghlForm: { formIds: [], planField: 'selected_plan', languageField: 'language', defaultLanguage: 'en' },
          inactivityThresholds: [7, 14, 30],
          outboxStuckSeconds: 300,
          registrationGraceSeconds: 60,
          ...o.settings,
        },
      };
      await startScheduler(schedulerDeps);
      const every = { everyMs: o.pollEveryMs ?? 1000 };
      const on = (p: 'ghl' | 'stripe' | 'plexai') => o.pollers?.includes(p) ?? true;
      if (ghl && on('ghl')) await q.schedule(QUEUES.schedulerPollGhl, 'poll-ghl', every, {});
      if (stripe && on('stripe')) await q.schedule(QUEUES.schedulerPollStripe, 'poll-stripe', every, {});
      if (plexai && on('plexai')) await q.schedule(QUEUES.schedulerPollPlexai, 'poll-plexai', every, {});
    } else {
      const q = client(service === 'notification' ? undefined : monitoring);
      await q.start();
      clients.push(q);
      if (service === 'plexai-sync') await startPlexaiSync({ prisma, queue: q, plexai: plexai! });
      if (service === 'ghl-sync') await startGhlSync({ prisma, queue: q, ghl: ghl!, stages: new StageResolver(ghl!, 'p_check') });
      if (service === 'billing') await startBilling({ prisma, queue: q, stripe: new StripeProvider(stripe!, CHECK_PRICES) });
      if (service === 'notification') await startNotification({ queue: q, channels: [new SlackChannel(o.urls.slack!)], context: { environment: `check-${o.tag}` } });
    }
  }

  return {
    prisma,
    prefix,
    queue,
    schedulerDeps,
    async stop() {
      for (const r of relays) await r.stop();
      // Schedules live in Redis: remove them so nothing fires after the check.
      const schedules = [
        ['poll-ghl', QUEUES.schedulerPollGhl],
        ['poll-stripe', QUEUES.schedulerPollStripe],
        ['poll-plexai', QUEUES.schedulerPollPlexai],
      ] as const;
      for (const [id, q] of schedules) await queue.queueFor(q).removeJobScheduler(id).catch(() => false);
      await Promise.all(clients.map((c) => c.stop({ graceful: false, timeoutMs: 5000 })));
    },
  };
}

/**
 * Delete what a check created: every Event whose external id contains `tag` (plus billing's
 * internal events for the given emails' subscriptions), their outbox rows, the subscriptions,
 * contacts and PlexAi snapshots, and every Redis key under the check's prefix.
 */
export async function cleanup(prisma: PrismaClient, tag: string, emails: string[]) {
  const subs = await prisma.subscription.findMany({ where: { email: { in: emails } }, select: { id: true } });
  const events = await prisma.event.findMany({
    where: { OR: [{ externalId: { contains: tag } }, { externalId: { in: subs.map((s) => `billing:expired:${s.id}`) } }] },
    select: { id: true },
  });
  for (const e of events) await prisma.outbox.deleteMany({ where: { data: { path: ['eventId'], equals: e.id } } });
  await prisma.event.deleteMany({ where: { id: { in: events.map((e) => e.id) } } });
  await prisma.subscription.deleteMany({ where: { email: { in: emails } } });
  await prisma.contactMap.deleteMany({ where: { email: { in: emails } } });
  await prisma.plexaiUserSnapshot.deleteMany({ where: { plexaiUserId: { contains: tag } } });
  const redis = new QueueClient({ redisUrl: env.REDIS_URL, logger: createLogger('cleanup', { level: 'silent' }) });
  await redis.start();
  for (const key of await redis.redis.keys(`check-${tag}:*`)) await redis.redis.del(key);
  await redis.stop();
}

/** The BullMQ state of every job of an Event (queue -> state), via the event -> jobs index. */
export async function eventJobStates(queue: QueueClient, eventId: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const ref of await queue.eventJobRefs(eventId)) {
    const job = await queue.queueFor(ref.queue).getJob(ref.jobId);
    out[ref.queue] = job ? await job.getState() : 'missing';
  }
  return out;
}
