// Phase 4 "Done when" check (docs/ROADMAP.md), LOCAL rehearsal:
//   a test payment activates the correct plan with correct dates; an unpaid form never activates anything.
//
// Real gateway (HTTP, Stripe signature), Postgres, pg-boss, billing + plexai-sync + ghl-sync job
// code and API clients. Stripe, PlexAi and GHL are mock HTTP servers that record what they get.
// The gateway gets a throwaway STRIPE_WEBHOOK_SECRET for this run.
//
// Run: npm run check:phase4   (needs local Postgres + migrations and the webhook secrets in .env)
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { GhlClient, PlexaiClient, StripeClient } from '@plexai-mw/clients';
import { GHL_STAGES, GHL_TAGS } from '@plexai-mw/contracts';
import { disconnectPrisma, getPrisma } from '@plexai-mw/db';
import { createLogger } from '@plexai-mw/logger';
import { ALL_QUEUES, QUEUES, QueueClient } from '@plexai-mw/queue';
import { signHmac } from '@plexai-mw/security';
import { addMonths } from '../services/billing/src/periods.js';
import { StripeProvider } from '../services/billing/src/providers/stripe.js';
import { startBilling } from '../services/billing/src/worker.js';
import { loadGatewayConfig } from '../services/gateway/src/config.js';
import { buildServer } from '../services/gateway/src/server.js';
import { TokenBucket } from '../services/ghl-sync/src/rateLimiter.js';
import { StageResolver } from '../services/ghl-sync/src/stages.js';
import { startGhlSync } from '../services/ghl-sync/src/worker.js';
import { startPlexaiSync } from '../services/plexai-sync/src/worker.js';

const STRIPE_SECRET = `whsec_check_${randomUUID()}`;
const gatewayConfig = loadGatewayConfig({ ...process.env, STRIPE_WEBHOOK_SECRET: STRIPE_SECRET });
const log = createLogger('phase4-check', { level: process.env.CHECK_LOG_LEVEL ?? 'warn' });

const results: Array<{ check: string; ok: boolean; detail: string }> = [];
const record = (check: string, ok: boolean, detail: string) => results.push({ check, ok, detail });

// --- mock external APIs -------------------------------------------------------------------------

interface Hit { method: string; path: string; body: any; idempotencyKey?: string; status: number }

async function readJson(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : undefined;
}

function mockServer(handle: (method: string, path: string, body: any) => { status: number; body?: unknown }) {
  const hits: Hit[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://mock');
    const body = await readJson(req);
    const out = handle(req.method ?? 'GET', url.pathname, body);
    hits.push({ method: req.method ?? 'GET', path: url.pathname, body, idempotencyKey: req.headers['idempotency-key'] as string | undefined, status: out.status });
    res.writeHead(out.status, { 'content-type': 'application/json' });
    res.end(out.body === undefined ? '' : JSON.stringify(out.body));
  });
  return { server, hits };
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const PRICES = { price_check_6m: '6_months', price_check_1y: '1_year' } as const;

const stripeObjects = new Map<string, unknown>();
const stripe = mockServer((method, path) => {
  const id = path.split('/').pop()!;
  const obj = stripeObjects.get(id);
  return method === 'GET' && obj ? { status: 200, body: obj } : { status: 404, body: { error: { message: `No such object: ${id}` } } };
});

const plexaiUsers = new Map<string, string>();
const plexai = mockServer((method, path, body) => {
  if (method === 'POST' && path === '/users') {
    const id = `usr_${randomUUID().slice(0, 8)}`;
    plexaiUsers.set(body.email, id);
    return { status: 201, body: { id, email: body.email, status: 'pending_payment' } };
  }
  const plan = path.match(/^\/users\/([^/]+)\/plan$/);
  if (method === 'POST' && plan) return { status: 200, body: { id: plan[1], status: 'active', ...body } };
  const status = path.match(/^\/users\/([^/]+)\/status$/);
  if (method === 'PATCH' && status) return { status: 200, body: { id: status[1], status: body.action === 'expire' ? 'expired' : 'suspended' } };
  return { status: 404, body: { error: { code: 'not_found', message: path } } };
});

const ghl = mockServer((method, path) => {
  if (/\/tags$/.test(path)) return { status: 200, body: { tags: [] } };
  if (method === 'PUT' && /^\/contacts\/[^/]+$/.test(path)) return { status: 200, body: {} };
  if (path === '/contacts/upsert') return { status: 200, body: { contact: { id: `c_${randomUUID().slice(0, 8)}` } } };
  if (path === '/opportunities/pipelines')
    return {
      status: 200,
      body: { pipelines: [{ id: 'p_check', name: 'PlexAi', stages: Object.values(GHL_STAGES).map((name) => ({ id: `s_${name}`, name })) }] },
    };
  if (path === '/opportunities/upsert') return { status: 200, body: { opportunity: { id: 'o_1' } } };
  return { status: 404, body: {} };
});

// --- helpers ------------------------------------------------------------------------------------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor<T>(fn: () => T | undefined | null | Promise<T | undefined | null>, timeoutMs = 30_000): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await sleep(250);
  }
  return undefined;
}

function checkoutSession(email: string, paid: boolean, price: keyof typeof PRICES) {
  return {
    id: `cs_check_${randomUUID().slice(0, 8)}`,
    object: 'checkout.session',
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

async function main() {
  const prisma = getPrisma();
  const [stripeUrl, plexaiUrl, ghlUrl] = await Promise.all([listen(stripe.server), listen(plexai.server), listen(ghl.server)]);

  const queues = Array.from({ length: 4 }, () => new QueueClient({ connectionString: gatewayConfig.DATABASE_URL, logger: log }));
  const [gwQueue, billingQueue, plexaiQueue, ghlQueue] = queues;
  await Promise.all(queues.map((q) => q.start(ALL_QUEUES)));

  const app = await buildServer({ config: gatewayConfig, prisma, queue: gwQueue, logger: log });
  const gatewayUrl = await app.listen({ port: 0, host: '127.0.0.1' });
  const poll = { pollingIntervalSeconds: 0.5 };
  const provider = new StripeProvider(new StripeClient({ secretKey: 'sk_test_check', baseUrl: stripeUrl }), PRICES);
  await startBilling({ prisma, queue: billingQueue, stripe: provider }, poll);
  await startPlexaiSync({ prisma, queue: plexaiQueue, plexai: new PlexaiClient({ baseUrl: plexaiUrl, apiKey: 'k' }) }, poll);
  const ghlClient = new GhlClient({ baseUrl: ghlUrl, locationId: 'loc', token: () => 't', beforeRequest: () => new TokenBucket({ capacity: 80, windowMs: 10_000 }).take() });
  await startGhlSync({ prisma, queue: ghlQueue, ghl: ghlClient, stages: new StageResolver(ghlClient, 'p_check') }, poll);

  const email = `phase4+${randomUUID().slice(0, 8)}@example.com`;
  const contactId = `c_form_${randomUUID().slice(0, 8)}`;
  const eventIds: string[] = [];
  const planCalls = () => plexai.hits.filter((h) => h.method === 'POST' && /\/plan$/.test(h.path));

  const sendStripe = async (type: string, object: { id: string } & Record<string, unknown>, createdSec: number, eventId = `evt_${randomUUID().replace(/-/g, '')}`) => {
    const body = JSON.stringify({ id: eventId, object: 'event', type, created: createdSec, data: { object } });
    const t = Math.floor(Date.now() / 1000);
    const res = await fetch(`${gatewayUrl}/webhooks/payments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${signHmac(`${t}.${body}`, STRIPE_SECRET)}` },
      body,
    });
    const json = (await res.json()) as { eventId: string; duplicate: boolean };
    eventIds.push(json.eventId);
    return { status: res.status, stripeEventId: eventId, body, ...json };
  };
  const jobDone = (eventId: string) =>
    waitFor(async () => {
      const [job] = await billingQueue.boss.findJobs(QUEUES.billingVerifyPayment.name, { data: { eventId } });
      return job && ['completed', 'failed'].includes(job.state) ? job.state : undefined;
    });

  try {
    // 1. GHL form signup (the form even names a plan). PlexAi user is created, pending payment.
    const form = JSON.stringify({ type: 'form.submitted', contactId, email, name: 'Phase Four', phone: '+15145550000', selectedPlan: '1_year', language: 'en' });
    const signup = await fetch(`${gatewayUrl}/webhooks/ghl`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-webhook-secret': gatewayConfig.GHL_WEBHOOK_SECRET }, body: form });
    eventIds.push(((await signup.json()) as { eventId: string }).eventId);
    const plexaiUserId = await waitFor(async () => (await prisma.contactMap.findUnique({ where: { email } }))?.plexaiUserId);
    await waitFor(() => ghl.hits.find((h) => h.path === '/opportunities/upsert'));
    await sleep(2000);
    record(
      'unpaid form: user created, NOTHING activated',
      Boolean(plexaiUserId) && planCalls().length === 0 && (await prisma.subscription.count({ where: { email } })) === 0,
      `user ${plexaiUserId}, 0 subscriptions, 0 plan calls`,
    );

    // 2. A checkout webhook whose BODY claims "paid", but Stripe's API says unpaid -> nothing.
    const unpaid = checkoutSession(email, false, 'price_check_1y');
    stripeObjects.set(unpaid.id, unpaid);
    const u = await sendStripe('checkout.session.completed', { ...unpaid, status: 'complete', payment_status: 'paid' }, Math.floor(Date.now() / 1000));
    const uState = await jobDone(u.eventId);
    record(
      'unpaid checkout (body lies "paid"): nothing',
      uState === 'completed' && planCalls().length === 0 && (await prisma.subscription.count({ where: { email } })) === 0,
      `job ${uState}; Stripe API says unpaid; 0 subscriptions`,
    );

    // 3. Paid 1-year checkout: correct plan and dates reach PlexAi.
    const paid = checkoutSession(email, true, 'price_check_1y');
    stripeObjects.set(paid.id, paid);
    const paidAtSec = Math.floor(Date.now() / 1000) - 60;
    const p = await sendStripe('checkout.session.completed', paid, paidAtSec);
    const call = await waitFor(() => planCalls()[0]);
    const sub = await prisma.subscription.findFirst({ where: { email } });
    const startsAt = new Date(paidAtSec * 1000);
    const endsAt = addMonths(startsAt, 12);
    record('stripe webhook accepted (signed)', p.status === 200 && !p.duplicate, `HTTP ${p.status}`);
    record(
      'Subscription: 1_year, active, dates',
      sub?.plan === '1_year' && sub.status === 'active' && sub.startsAt?.getTime() === startsAt.getTime() && sub.endsAt?.getTime() === endsAt.getTime(),
      sub ? `${sub.startsAt?.toISOString()} -> ${sub.endsAt?.toISOString()}` : 'no row',
    );
    record(
      'PlexAi: plan activated with correct dates',
      call?.path === `/users/${plexaiUserId}/plan` &&
        call.body.plan === '1_year' &&
        call.body.startsAt === startsAt.toISOString() &&
        call.body.endsAt === endsAt.toISOString() &&
        call.body.subscriptionId === sub?.id &&
        call.idempotencyKey === sub?.id,
      call ? `POST ${call.path} ${call.body.plan} ${call.body.startsAt} -> ${call.body.endsAt}` : 'no call',
    );
    const customerTag = await waitFor(() => ghl.hits.find((h) => h.path === `/contacts/${contactId}/tags` && h.method === 'POST' && h.body.tags[0] === GHL_TAGS.customer('1_year')));
    const removed = await waitFor(() => ghl.hits.find((h) => h.path === `/contacts/${contactId}/tags` && h.method === 'DELETE' && h.body.tags.includes(GHL_TAGS.pendingPayment)));
    const stage = await waitFor(() => ghl.hits.find((h) => h.path === '/opportunities/upsert' && h.body.pipelineStageId === `s_${GHL_STAGES.customer}`));
    record('GHL: customer tag, pending removed, stage', Boolean(customerTag && removed && stage), `+"${GHL_TAGS.customer('1_year')}", -"${GHL_TAGS.pendingPayment}", stage ${GHL_STAGES.customer}`);

    // 4. Stripe re-delivers the same event: no second period, no second activation.
    const replay = await fetch(`${gatewayUrl}/webhooks/payments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': (() => { const t = Math.floor(Date.now() / 1000); return `t=${t},v1=${signHmac(`${t}.${p.body}`, STRIPE_SECRET)}`; })() },
      body: p.body,
    });
    const replayJson = (await replay.json()) as { duplicate: boolean };
    await sleep(1500);
    record('replayed payment: no double activation', replayJson.duplicate && planCalls().length === 1 && (await prisma.subscription.count({ where: { email } })) === 1, `duplicate=${replayJson.duplicate}, 1 period, 1 plan call`);

    // 5. Time passes: the period ends -> sweep -> PlexAi expire + GHL tag.
    await prisma.subscription.update({ where: { id: sub!.id }, data: { endsAt: new Date(Date.now() - 1000) } });
    await billingQueue.publish(QUEUES.billingExpirySweep, {});
    const expire = await waitFor(() => plexai.hits.find((h) => h.method === 'PATCH' && h.path === `/users/${plexaiUserId}/status` && h.body.action === 'expire'));
    const expiredTag = await waitFor(() => ghl.hits.find((h) => h.path === `/contacts/${contactId}/tags` && h.method === 'POST' && h.body.tags[0] === GHL_TAGS.expired));
    const after = await prisma.subscription.findUnique({ where: { id: sub!.id } });
    record('expiry: PlexAi expired + GHL tagged', Boolean(expire && expiredTag) && after?.status === 'expired', `status ${after?.status}, PATCH expire, +"${GHL_TAGS.expired}"`);
  } finally {
    const subs = await prisma.subscription.findMany({ where: { email }, select: { id: true } });
    const internal = await prisma.event.findMany({ where: { externalId: { in: subs.map((s) => `billing:expired:${s.id}`) } }, select: { id: true } });
    const allEvents = [...eventIds.filter(Boolean), ...internal.map((e) => e.id)];
    for (const q of ALL_QUEUES) {
      const found = [
        ...(await Promise.all(allEvents.map((eventId) => gwQueue.boss.findJobs(q.name, { data: { eventId } })))).flat(),
        ...(await Promise.all(subs.map((s) => gwQueue.boss.findJobs(q.name, { data: { subscriptionId: s.id } })))).flat(),
      ];
      if (found.length) await gwQueue.boss.deleteJob(q.name, [...new Set(found.map((j) => j.id))]);
    }
    await prisma.subscription.deleteMany({ where: { email } });
    await prisma.event.deleteMany({ where: { id: { in: allEvents } } });
    await prisma.contactMap.deleteMany({ where: { email } });
    await app.close();
    await Promise.all(queues.map((q) => q.stop({ graceful: false })));
    for (const m of [stripe, plexai, ghl]) m.server.close();
    await disconnectPrisma();

    const ok = results.length > 0 && results.every((r) => r.ok);
    console.log('\nPhase 4 check: payment -> correct plan + dates; unpaid never activates (local, mocked APIs)\n');
    for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.check.padEnd(44)} ${r.detail}`);
    console.log(ok ? '\nRESULT: PASS\n' : '\nRESULT: FAIL\n');
    process.exitCode = ok ? 0 : 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
