import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StripeCharge, StripeCheckoutSession, StripeInvoice, StripePaymentIntent } from '@plexai-mw/clients';
import { GHL_STAGES, GHL_TAGS } from '@plexai-mw/contracts';
import { disconnectPrisma, getPrisma, linkContact } from '@plexai-mw/db';
import { createLogger } from '@plexai-mw/logger';
import { QUEUES, QueueClient, type JobContext } from '@plexai-mw/queue';
import type { BillingDeps } from './deps.js';
import { expirySweep, handleExpiry } from './jobs/handleExpiry.js';
import { handleRenewal } from './jobs/handleRenewal.js';
import { verifyPayment } from './jobs/verifyPayment.js';
import { addMonths, periodFor } from './periods.js';
import { PaymentMappingError, StripeProvider, type StripeApi } from './providers/stripe.js';
import { BILLING_QUEUES } from './worker.js';

const PRICES = { price_6m: '6_months', price_1y: '1_year' } as const;
const logger = createLogger('billing-test', { level: 'silent' });
const ctx = (): JobContext => ({ jobId: randomUUID(), queue: 'test', retryCount: 0, signal: new AbortController().signal, log: logger });

/** Stripe objects by id; anything not stored answers 404-like errors. */
function fakeStripe() {
  const objects = new Map<string, unknown>();
  const get = <T>(id: string) => {
    const o = objects.get(id);
    if (!o) throw new Error(`stripe: no such object ${id}`);
    return Promise.resolve(o as T);
  };
  const api: StripeApi = {
    getCheckoutSession: (id) => get<StripeCheckoutSession>(id),
    getInvoice: (id) => get<StripeInvoice>(id),
    getPaymentIntent: (id) => get<StripePaymentIntent>(id),
    getCharge: (id) => get<StripeCharge>(id),
  };
  return { api, objects, provider: new StripeProvider(api, PRICES) };
}

function session(over: Partial<StripeCheckoutSession> & { email?: string; price?: string } = {}): StripeCheckoutSession {
  const { email = 'buyer@example.com', price = 'price_1y', ...rest } = over;
  return {
    id: `cs_${randomUUID()}`,
    object: 'checkout.session',
    mode: 'payment',
    status: 'complete',
    payment_status: 'paid',
    amount_total: 49900,
    currency: 'cad',
    customer_details: { email: 'other@example.com' },
    metadata: { email, ghlContactId: 'c_meta' },
    payment_intent: `pi_${randomUUID()}`,
    subscription: null,
    invoice: null,
    line_items: { data: [{ price: { id: price } }] },
    ...rest,
  };
}

function invoice(over: Partial<StripeInvoice> & { email?: string } = {}): StripeInvoice {
  const { email = 'buyer@example.com', ...rest } = over;
  return {
    id: `in_${randomUUID()}`,
    object: 'invoice',
    status: 'paid',
    billing_reason: 'subscription_cycle',
    customer_email: email,
    subscription: 'sub_1',
    payment_intent: `pi_${randomUUID()}`,
    amount_paid: 49900,
    currency: 'cad',
    lines: { data: [{ price: { id: 'price_1y' } }] },
    ...rest,
  };
}

describe('periods', () => {
  it('adds calendar months in UTC, clamping to month end', () => {
    expect(addMonths(new Date('2026-01-31T10:00:00Z'), 1).toISOString()).toBe('2026-02-28T10:00:00.000Z');
    expect(addMonths(new Date('2027-08-31T00:00:00Z'), 6).toISOString()).toBe('2028-02-29T00:00:00.000Z');
    expect(addMonths(new Date('2026-03-15T12:30:00Z'), 12).toISOString()).toBe('2027-03-15T12:30:00.000Z');
  });

  it('starts at payment time, or at the end of a still-running period', () => {
    const paid = new Date('2026-06-01T00:00:00Z');
    expect(periodFor('6_months', paid)).toEqual({ startsAt: paid, endsAt: new Date('2026-12-01T00:00:00Z') });
    const running = new Date('2026-07-01T00:00:00Z');
    expect(periodFor('1_year', paid, running)).toEqual({ startsAt: running, endsAt: new Date('2027-07-01T00:00:00Z') });
    expect(periodFor('1_year', paid, new Date('2026-05-01T00:00:00Z')).startsAt).toEqual(paid); // already over
  });
});

describe('StripeProvider', () => {
  it('a paid session yields plan from the Price id and email from metadata', async () => {
    const s = fakeStripe();
    const cs = session({ price: 'price_6m' });
    s.objects.set(cs.id, cs);
    const v = await s.provider.verifyCheckoutSession(cs.id);
    expect(v).toEqual({
      paid: true,
      payment: {
        provider: 'stripe',
        providerRef: cs.id,
        paymentRef: cs.payment_intent,
        providerSubscriptionId: null,
        email: 'buyer@example.com',
        plan: '6_months',
        amount: 49900,
        currency: 'CAD',
        ghlContactId: 'c_meta',
      },
    });
  });

  it('an unpaid or open session is not a payment', async () => {
    const s = fakeStripe();
    const a = session({ payment_status: 'unpaid' });
    const b = session({ status: 'open' });
    s.objects.set(a.id, a).set(b.id, b);
    expect(await s.provider.verifyCheckoutSession(a.id)).toMatchObject({ paid: false });
    expect(await s.provider.verifyCheckoutSession(b.id)).toMatchObject({ paid: false });
  });

  it('refuses a session with no known plan price or no email', async () => {
    const s = fakeStripe();
    const a = session({ price: 'price_unknown' });
    const b = session({ metadata: {}, customer_details: { email: null } });
    s.objects.set(a.id, a).set(b.id, b);
    await expect(s.provider.verifyCheckoutSession(a.id)).rejects.toBeInstanceOf(PaymentMappingError);
    await expect(s.provider.verifyCheckoutSession(b.id)).rejects.toThrow('no customer email');
  });

  it('reports refunds and failed payments from the re-fetched objects', async () => {
    const s = fakeStripe();
    s.objects.set('ch_1', { id: 'ch_1', object: 'charge', refunded: true, amount: 1, amount_refunded: 1, payment_intent: 'pi_1', invoice: null });
    s.objects.set('pi_f', { id: 'pi_f', object: 'payment_intent', status: 'requires_payment_method', receipt_email: 'X@Example.com', metadata: {}, last_payment_error: { message: 'card declined' } });
    expect(await s.provider.refund('ch_1')).toEqual({ fullyRefunded: true, paymentRefs: ['pi_1'] });
    expect(await s.provider.failedPayment('payment_intent', 'pi_f')).toEqual({ failed: true, email: 'x@example.com', reason: 'card declined' });
  });
});

describe.skipIf(!process.env.DATABASE_URL || !process.env.REDIS_URL)('billing jobs (against Postgres + Redis)', () => {
  const prisma = getPrisma();
  let queue: QueueClient;
  const emails: string[] = [];
  const eventIds: string[] = [];

  const person = async (linked = true) => {
    const email = `billing+${randomUUID()}@example.com`;
    emails.push(email);
    if (linked) await linkContact(prisma, { email, plexaiUserId: `usr_${randomUUID()}`, ghlContactId: `c_${randomUUID()}` });
    return email;
  };
  const stripeEvent = async (type: string, objectId: string, created: Date) => {
    const id = `evt_${randomUUID().replace(/-/g, '')}`;
    const row = await prisma.event.create({
      data: {
        externalId: `stripe:${id}`,
        source: 'stripe',
        type,
        payload: { id, object: 'event', type, created: Math.floor(created.getTime() / 1000), data: { object: { id: objectId } } },
      },
    });
    eventIds.push(row.id);
    return row.id;
  };
  /** Jobs published to `queueName` whose data matches `filter`: outbox rows (transactional) and Redis jobs (direct). */
  const jobs = async (queueName: string, filter: Record<string, unknown>) => {
    const matches = (d: any) => Object.entries(filter).every(([k, v]) => d?.[k] === v);
    const rows = await prisma.outbox.findMany({ where: { queue: queueName }, orderBy: { createdAt: 'asc' } });
    const redis = await queue.queueFor(queueName).getJobs(['waiting', 'delayed', 'prioritized', 'active', 'completed', 'failed']);
    return [...rows.map((r) => r.data), ...redis.map((j) => j.data)].filter(matches) as any[];
  };
  const subs = (email: string) => prisma.subscription.findMany({ where: { email }, orderBy: { startsAt: 'asc' } });
  const deps = (s = fakeStripe(), now = () => new Date()): BillingDeps => ({ prisma, queue, stripe: s.provider, now });

  const prefix = `test-${randomUUID().slice(0, 8)}`;
  beforeAll(async () => {
    // Own Redis prefix: the queues hold only this test's jobs.
    queue = new QueueClient({ redisUrl: process.env.REDIS_URL!, logger, prefix });
    await queue.start(BILLING_QUEUES);
  });

  afterAll(async () => {
    const rows = await prisma.subscription.findMany({ where: { email: { in: emails } }, select: { id: true } });
    const internal = await prisma.event.findMany({ where: { externalId: { in: rows.map((r) => `billing:expired:${r.id}`) } }, select: { id: true } });
    const allEvents = [...eventIds, ...internal.map((e) => e.id)];
    for (const eventId of allEvents) await prisma.outbox.deleteMany({ where: { data: { path: ['eventId'], equals: eventId } } });
    for (const key of await queue.redis.keys(`${prefix}:*`)) await queue.redis.del(key);
    await prisma.subscription.deleteMany({ where: { email: { in: emails } } });
    await prisma.event.deleteMany({ where: { id: { in: allEvents } } });
    await prisma.contactMap.deleteMany({ where: { email: { in: emails } } });
    await queue.stop({ graceful: false });
    await disconnectPrisma();
  });

  it('a verified checkout records the period and enqueues activation with the right dates', async () => {
    const s = fakeStripe();
    const email = await person();
    const cs = session({ email, price: 'price_1y' });
    s.objects.set(cs.id, cs);
    const paidAt = new Date('2026-03-10T15:00:00Z');
    const eventId = await stripeEvent('checkout.session.completed', cs.id, paidAt);

    await verifyPayment(deps(s), { eventId }, ctx());

    const [row] = await subs(email);
    expect(row).toMatchObject({
      plan: '1_year',
      status: 'active',
      startsAt: paidAt,
      endsAt: new Date('2027-03-10T15:00:00Z'),
      provider: 'stripe',
      providerRef: cs.id,
      paymentRef: cs.payment_intent,
      amount: 49900,
      currency: 'CAD',
    });
    const link = await prisma.contactMap.findUniqueOrThrow({ where: { email } });
    expect(await jobs(QUEUES.plexaiActivatePlan.name, { eventId })).toEqual([
      {
        eventId,
        subscriptionId: row.id,
        plexaiUserId: link.plexaiUserId,
        plan: '1_year',
        startsAt: '2026-03-10T15:00:00.000Z',
        endsAt: '2027-03-10T15:00:00.000Z',
        paymentRef: cs.payment_intent,
      },
    ]);
    const [tags] = await jobs(QUEUES.ghlApplyTags.name, { eventId });
    expect(tags.add).toEqual([GHL_TAGS.customer('1_year')]);
    expect(tags.remove).toContain(GHL_TAGS.pendingPayment);
    expect((await jobs(QUEUES.ghlUpdatePipeline.name, { eventId }))[0].stage).toBe(GHL_STAGES.customer);

    // Replaying the job changes nothing.
    await verifyPayment(deps(s), { eventId }, ctx());
    expect(await subs(email)).toHaveLength(1);
    expect(await jobs(QUEUES.plexaiActivatePlan.name, { eventId })).toHaveLength(1);
  });

  it('an unpaid checkout activates nothing', async () => {
    const s = fakeStripe();
    const email = await person();
    const cs = session({ email, payment_status: 'unpaid' });
    s.objects.set(cs.id, cs);
    const eventId = await stripeEvent('checkout.session.completed', cs.id, new Date());
    await verifyPayment(deps(s), { eventId }, ctx());
    expect(await subs(email)).toEqual([]);
    expect(await jobs(QUEUES.plexaiActivatePlan.name, { eventId })).toEqual([]);
  });

  it('records the payment, then waits (retries) until the PlexAi user is linked', async () => {
    const s = fakeStripe();
    const email = await person(false);
    const cs = session({ email });
    s.objects.set(cs.id, cs);
    const eventId = await stripeEvent('checkout.session.completed', cs.id, new Date());

    await expect(verifyPayment(deps(s), { eventId }, ctx())).rejects.toThrow('No PlexAi user linked');
    expect(await subs(email)).toHaveLength(1);
    expect(await jobs(QUEUES.plexaiActivatePlan.name, { eventId })).toEqual([]);

    await linkContact(prisma, { email, plexaiUserId: `usr_${randomUUID()}` });
    await verifyPayment(deps(s), { eventId }, ctx());
    expect(await jobs(QUEUES.plexaiActivatePlan.name, { eventId })).toHaveLength(1);
    expect(await subs(email)).toHaveLength(1);
  });

  it('an early re-purchase starts when the current period ends', async () => {
    const s = fakeStripe();
    const email = await person();
    const first = session({ email, price: 'price_6m' });
    const second = session({ email, price: 'price_6m' });
    s.objects.set(first.id, first).set(second.id, second);
    await verifyPayment(deps(s), { eventId: await stripeEvent('checkout.session.completed', first.id, new Date('2030-01-01T00:00:00Z')) }, ctx());
    await verifyPayment(deps(s), { eventId: await stripeEvent('checkout.session.completed', second.id, new Date('2030-03-01T00:00:00Z')) }, ctx());
    const [a, b] = await subs(email);
    expect(a.endsAt).toEqual(new Date('2030-07-01T00:00:00Z'));
    expect(b.startsAt).toEqual(a.endsAt);
    expect(b.endsAt).toEqual(new Date('2031-01-01T00:00:00Z'));
  });

  it('invoice.paid: renewal adds the next period; the first invoice is ignored', async () => {
    const s = fakeStripe();
    const email = await person();
    const cs = session({ email, mode: 'subscription', subscription: 'sub_r', invoice: 'in_first', payment_intent: null });
    const firstInvoice = invoice({ email, id: `in_${randomUUID()}`, billing_reason: 'subscription_create', subscription: 'sub_r' });
    const renewal = invoice({ email, subscription: 'sub_r' });
    s.objects.set(cs.id, cs).set(firstInvoice.id, firstInvoice).set(renewal.id, renewal);

    await verifyPayment(deps(s), { eventId: await stripeEvent('checkout.session.completed', cs.id, new Date('2031-01-01T00:00:00Z')) }, ctx());
    const firstEvent = await stripeEvent('invoice.paid', firstInvoice.id, new Date('2031-01-01T00:00:01Z'));
    await verifyPayment(deps(s), { eventId: firstEvent }, ctx());
    expect(await jobs(QUEUES.billingHandleRenewal.name, { eventId: firstEvent })).toHaveLength(1);
    await handleRenewal(deps(s), { eventId: firstEvent }, ctx());
    expect(await subs(email)).toHaveLength(1);

    const renewalEvent = await stripeEvent('invoice.paid', renewal.id, new Date('2031-12-30T00:00:00Z'));
    await handleRenewal(deps(s), { eventId: renewalEvent }, ctx());
    const [p1, p2] = await subs(email);
    expect(p1.providerSubscriptionId).toBe('sub_r');
    expect(p2).toMatchObject({ providerRef: renewal.id, providerSubscriptionId: 'sub_r', startsAt: p1.endsAt, endsAt: new Date('2033-01-01T00:00:00Z') });
    expect(await jobs(QUEUES.plexaiActivatePlan.name, { eventId: renewalEvent })).toHaveLength(1);
  });

  it('expiry: the sweep finds due periods; access ends unless another period covers it', async () => {
    const s = fakeStripe();
    const now = new Date('2032-01-01T00:00:00Z');
    const expired = await person();
    const covered = await person();
    const mk = (email: string, startsAt: string, endsAt: string) =>
      prisma.subscription.create({
        data: { email, plan: '6_months', status: 'active', startsAt: new Date(startsAt), endsAt: new Date(endsAt), provider: 'stripe', providerRef: `cs_${randomUUID()}` },
      });
    const due = await mk(expired, '2031-06-01T00:00:00Z', '2031-12-01T00:00:00Z');
    const dueCovered = await mk(covered, '2031-06-01T00:00:00Z', '2031-12-01T00:00:00Z');
    await mk(covered, '2031-12-01T00:00:00Z', '2032-06-01T00:00:00Z');

    await expirySweep(deps(s, () => now), {}, ctx());
    expect(await jobs(QUEUES.billingHandleExpiry.name, { subscriptionId: due.id })).toHaveLength(1);

    await handleExpiry(deps(s, () => now), { subscriptionId: due.id }, ctx());
    await handleExpiry(deps(s, () => now), { subscriptionId: due.id }, ctx()); // idempotent
    expect((await prisma.subscription.findUniqueOrThrow({ where: { id: due.id } })).status).toBe('expired');
    const event = await prisma.event.findUniqueOrThrow({ where: { externalId: `billing:expired:${due.id}` } });
    const link = await prisma.contactMap.findUniqueOrThrow({ where: { email: expired } });
    expect(await jobs(QUEUES.plexaiUpdateStatus.name, { eventId: event.id })).toEqual([{ eventId: event.id, plexaiUserId: link.plexaiUserId, action: 'expire' }]);
    expect((await jobs(QUEUES.ghlApplyTags.name, { eventId: event.id }))[0].add).toEqual([GHL_TAGS.expired]);

    await handleExpiry(deps(s, () => now), { subscriptionId: dueCovered.id }, ctx());
    const coveredEvent = await prisma.event.findUniqueOrThrow({ where: { externalId: `billing:expired:${dueCovered.id}` } });
    expect(await jobs(QUEUES.plexaiUpdateStatus.name, { eventId: coveredEvent.id })).toEqual([]);
  });

  it('a full refund cancels the period and suspends; a partial refund does nothing', async () => {
    const s = fakeStripe();
    const email = await person();
    const cs = session({ email });
    s.objects.set(cs.id, cs);
    await verifyPayment(deps(s), { eventId: await stripeEvent('checkout.session.completed', cs.id, new Date()) }, ctx());

    s.objects.set('ch_partial', { id: 'ch_partial', object: 'charge', refunded: false, amount: 49900, amount_refunded: 100, payment_intent: cs.payment_intent });
    await verifyPayment(deps(s), { eventId: await stripeEvent('charge.refunded', 'ch_partial', new Date()) }, ctx());
    expect((await subs(email))[0].status).toBe('active');

    s.objects.set('ch_full', { id: 'ch_full', object: 'charge', refunded: true, amount: 49900, amount_refunded: 49900, payment_intent: cs.payment_intent });
    const refundEvent = await stripeEvent('charge.refunded', 'ch_full', new Date());
    await verifyPayment(deps(s), { eventId: refundEvent }, ctx());
    expect((await subs(email))[0].status).toBe('refunded');
    expect((await jobs(QUEUES.plexaiUpdateStatus.name, { eventId: refundEvent }))[0].action).toBe('suspend');
    expect((await jobs(QUEUES.ghlApplyTags.name, { eventId: refundEvent }))[0].add).toEqual([GHL_TAGS.refunded]);
  });

  it('a failed payment tags GHL but changes no access', async () => {
    const s = fakeStripe();
    const email = await person();
    const inv = invoice({ email, status: 'open' });
    s.objects.set(inv.id, inv);
    const eventId = await stripeEvent('invoice.payment_failed', inv.id, new Date());
    await verifyPayment(deps(s), { eventId }, ctx());
    expect(await jobs(QUEUES.ghlApplyTags.name, { eventId })).toEqual([{ eventId, email, add: [GHL_TAGS.paymentFailed], remove: [] }]);
    expect(await subs(email)).toEqual([]);
  });
});
