import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectPrisma, getPrisma } from '@plexai-mw/db';
import { createLogger } from '@plexai-mw/logger';
import { QUEUES, QueueClient } from '@plexai-mw/queue';
import { signHmac } from '@plexai-mw/security';
import { loadGatewayConfig } from './config.js';
import { buildServer } from './server.js';

const SECRETS = {
  GHL_WEBHOOK_SECRET: 'ghl-test-secret',
  PLEXAI_WEBHOOK_SECRET: 'plexai-test-secret',
  STRIPE_WEBHOOK_SECRET: 'whsec_test',
};
const NOW_MS = Date.now();
const now = () => NOW_MS;
const ts = String(Math.floor(NOW_MS / 1000));

function plexaiRequest(body: string, opts: { secret?: string; timestamp?: string } = {}) {
  const t = opts.timestamp ?? ts;
  return {
    method: 'POST' as const,
    url: '/webhooks/plexai',
    headers: {
      'content-type': 'application/json',
      'x-plexai-timestamp': t,
      'x-plexai-signature': `sha256=${signHmac(`${t}.${body}`, opts.secret ?? SECRETS.PLEXAI_WEBHOOK_SECRET)}`,
    },
    payload: body,
  };
}

function stripeRequest(body: string, secret = SECRETS.STRIPE_WEBHOOK_SECRET) {
  return {
    method: 'POST' as const,
    url: '/webhooks/payments',
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'stripe-signature': `t=${ts},v1=${signHmac(`${ts}.${body}`, secret)}`,
    },
    payload: body,
  };
}

function ghlRequest(body: string, secret: string | null = SECRETS.GHL_WEBHOOK_SECRET) {
  return {
    method: 'POST' as const,
    url: '/webhooks/ghl',
    headers: { 'content-type': 'application/json', ...(secret ? { 'x-webhook-secret': secret } : {}) },
    payload: body,
  };
}

const plexaiBody = (id = `evt_${randomUUID()}`) =>
  JSON.stringify({
    id,
    type: 'user.registered',
    occurredAt: new Date(NOW_MS).toISOString(),
    data: { userId: 'usr_1', email: `jane+${randomUUID()}@example.com`, name: 'Jane', phone: null, language: 'fr' },
  });

const ghlBody = () =>
  JSON.stringify({
    type: 'form.submitted',
    contactId: `c_${randomUUID()}`,
    email: `Lead+${randomUUID()}@Example.com`,
    name: 'Lead',
    phone: '+15145550000',
    selectedPlan: '1_year',
    language: 'en',
  });

const stripeBody = (type = 'checkout.session.completed') =>
  JSON.stringify({ id: `evt_${randomUUID().replace(/-/g, '')}`, object: 'event', type, data: { object: {} } });

describe.skipIf(!process.env.DATABASE_URL)('gateway (against Postgres)', () => {
  const prisma = getPrisma();
  const logger = createLogger('gateway-test', { level: 'silent' });
  let queue: QueueClient;
  let app: FastifyInstance;
  const createdEvents: string[] = [];

  async function eventCount(externalIdPrefix: string) {
    return prisma.event.count({ where: { externalId: { startsWith: externalIdPrefix } } });
  }
  async function jobsFor(queueName: string, eventId: string) {
    return queue.boss.findJobs(queueName, { data: { eventId } });
  }
  function track(res: { json: () => { eventId?: string } }) {
    const id = res.json().eventId;
    if (id) createdEvents.push(id);
    return id;
  }

  beforeAll(async () => {
    queue = new QueueClient({ connectionString: process.env.DATABASE_URL!, logger });
    await queue.start([QUEUES.ghlHandlePlexaiEvent, QUEUES.plexaiCreateUser, QUEUES.billingVerifyPayment]);
    const config = loadGatewayConfig({ DATABASE_URL: process.env.DATABASE_URL, ...SECRETS });
    app = await buildServer({ config, prisma, queue, logger, now });
  });

  afterAll(async () => {
    for (const eventId of createdEvents) {
      for (const q of [QUEUES.ghlHandlePlexaiEvent, QUEUES.plexaiCreateUser, QUEUES.billingVerifyPayment]) {
        const jobs = await jobsFor(q.name, eventId);
        if (jobs.length) await queue.boss.deleteJob(q.name, jobs.map((j) => j.id));
      }
    }
    await prisma.event.deleteMany({ where: { id: { in: createdEvents } } });
    await app.close();
    await queue.stop({ graceful: false });
    await disconnectPrisma();
  });

  it('GET /health reports the database', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', db: 'ok' });
  });

  describe('POST /webhooks/plexai', () => {
    it('stores a signed event and enqueues ghl.handlePlexaiEvent in the same step', async () => {
      const id = `evt_${randomUUID()}`;
      const res = await app.inject(plexaiRequest(plexaiBody(id)));
      expect(res.statusCode).toBe(200);
      const eventId = track(res)!;
      const event = await prisma.event.findUniqueOrThrow({ where: { id: eventId } });
      expect(event).toMatchObject({ externalId: `plexai:${id}`, source: 'plexai', type: 'user.registered', status: 'pending' });
      expect(await jobsFor(QUEUES.ghlHandlePlexaiEvent.name, eventId)).toHaveLength(1);
    });

    it('acknowledges a duplicate without storing or enqueueing again', async () => {
      const body = plexaiBody();
      const first = await app.inject(plexaiRequest(body));
      const eventId = track(first)!;
      const second = await app.inject(plexaiRequest(body));
      expect(second.statusCode).toBe(200);
      expect(second.json()).toEqual({ received: true, eventId, duplicate: true });
      expect(await jobsFor(QUEUES.ghlHandlePlexaiEvent.name, eventId)).toHaveLength(1);
    });

    it('rejects unsigned, forged, stale and replayed requests', async () => {
      const id = `evt_${randomUUID()}`;
      const body = plexaiBody(id);
      const unsigned = await app.inject({ method: 'POST', url: '/webhooks/plexai', headers: { 'content-type': 'application/json' }, payload: body });
      const forged = await app.inject(plexaiRequest(body, { secret: 'wrong' }));
      const stale = await app.inject(plexaiRequest(body, { timestamp: String(Number(ts) - 3600) }));
      const tampered = plexaiRequest(body);
      tampered.payload = body.replace('Jane', 'Mallory');
      const replayed = await app.inject(tampered);
      for (const res of [unsigned, forged, stale, replayed]) {
        expect(res.statusCode).toBe(401);
        expect(res.json()).toEqual({ error: 'invalid_signature' });
      }
      expect(await eventCount(`plexai:${id}`)).toBe(0);
    });

    it('rejects a signed but invalid payload with 400 and stores nothing', async () => {
      const body = JSON.stringify({ id: 'evt_bad', type: 'user.registered', occurredAt: 'nope', data: {} });
      const res = await app.inject(plexaiRequest(body));
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('invalid_payload');
      const notJson = await app.inject(plexaiRequest('{not json'));
      expect(notJson.statusCode).toBe(400);
      expect(await eventCount('plexai:evt_bad')).toBe(0);
    });
  });

  describe('POST /webhooks/ghl', () => {
    it('stores the form and enqueues plexai.createUser with normalized data', async () => {
      const body = ghlBody();
      const res = await app.inject(ghlRequest(body));
      expect(res.statusCode).toBe(200);
      const eventId = track(res)!;
      const [job] = await jobsFor(QUEUES.plexaiCreateUser.name, eventId);
      const sent = JSON.parse(body);
      expect(job?.data).toMatchObject({ eventId, email: sent.email.toLowerCase(), ghlContactId: sent.contactId, language: 'en' });
      // GHL retries send identical bytes: deduplicated.
      const retry = await app.inject(ghlRequest(body));
      expect(retry.json()).toMatchObject({ duplicate: true, eventId });
    });

    it('rejects a missing or wrong secret', async () => {
      expect((await app.inject(ghlRequest(ghlBody(), null))).statusCode).toBe(401);
      expect((await app.inject(ghlRequest(ghlBody(), 'guess'))).statusCode).toBe(401);
    });

    it('never activates a plan from form data: only plexai.createUser is enqueued', async () => {
      const res = await app.inject(ghlRequest(ghlBody()));
      const eventId = track(res)!;
      expect(await jobsFor(QUEUES.billingVerifyPayment.name, eventId)).toHaveLength(0);
    });
  });

  describe('POST /webhooks/payments', () => {
    it('stores a verified Stripe event and enqueues billing.verifyPayment', async () => {
      const body = stripeBody();
      const res = await app.inject(stripeRequest(body));
      expect(res.statusCode).toBe(200);
      const eventId = track(res)!;
      const event = await prisma.event.findUniqueOrThrow({ where: { id: eventId } });
      expect(event).toMatchObject({ source: 'stripe', type: 'checkout.session.completed', externalId: `stripe:${JSON.parse(body).id}` });
      expect(await jobsFor(QUEUES.billingVerifyPayment.name, eventId)).toHaveLength(1);
    });

    it('acknowledges but ignores unhandled Stripe event types', async () => {
      const body = stripeBody('customer.created');
      const res = await app.inject(stripeRequest(body));
      expect(res.json()).toEqual({ received: true, ignored: true });
      expect(await eventCount(`stripe:${JSON.parse(body).id}`)).toBe(0);
    });

    it('rejects a forged Stripe signature', async () => {
      const res = await app.inject(stripeRequest(stripeBody(), 'whsec_attacker'));
      expect(res.statusCode).toBe(401);
    });

    it('answers 503 when Stripe is not configured', async () => {
      const config = loadGatewayConfig({ DATABASE_URL: process.env.DATABASE_URL, GHL_WEBHOOK_SECRET: 'x', PLEXAI_WEBHOOK_SECRET: 'y' });
      const noStripe = await buildServer({ config, prisma, queue, logger, now });
      const res = await noStripe.inject(stripeRequest(stripeBody()));
      expect(res.statusCode).toBe(503);
      await noStripe.close();
    });
  });

  it('rate limits per IP, but never /health', async () => {
    const config = loadGatewayConfig({ DATABASE_URL: process.env.DATABASE_URL, ...SECRETS, RATE_LIMIT_PER_MINUTE: '2' });
    const limited = await buildServer({ config, prisma, queue, logger, now });
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await limited.inject(ghlRequest('{}', 'wrong'))).statusCode);
    expect(codes).toEqual([401, 401, 429]);
    expect((await limited.inject(ghlRequest('{}', 'wrong'))).json()).toEqual({ error: 'rate_limited' });
    for (let i = 0; i < 3; i++) expect((await limited.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    await limited.close();
  });

  it('rejects bodies over 1 MB', async () => {
    const res = await app.inject(ghlRequest('x'.repeat(1024 * 1024 + 1)));
    expect(res.statusCode).toBe(413);
  });
});
