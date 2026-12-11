// Phase 4 "Done when" check (docs/ROADMAP.md), LOCAL rehearsal, on the Phase 7 design (polling):
//   a test payment activates the correct plan with correct dates; an unpaid form never activates anything.
//
// The scheduler's Stripe poller reads the Events API (no webhook, no signature: authenticated with
// the secret key), stores each event with its billing.verifyPayment job (outbox), and billing
// re-fetches the object from Stripe before acting. Real Postgres, Redis/BullMQ, scheduler, billing,
// plexai-sync, ghl-sync; Stripe, PlexAi and GHL are mock servers that record what they get.
//
// Run: npm run check:phase4   (needs local Postgres + Redis and migrations; stop `npm run dev` first)
import { randomUUID } from 'node:crypto';
import { GHL_STAGES, GHL_TAGS } from '@plexai-mw/contracts';
import { disconnectPrisma, getPrisma } from '@plexai-mw/db';
import { QUEUES } from '@plexai-mw/queue';
import { addMonths } from '../services/billing/src/periods.js';
import {
  GhlFeed, PlexaiFeed, StripeFeed, checkLogger, checkoutSession, cleanup, closeServer, eventJobStates, ghlContactsApi, listen, mockServer, report, resetPollerCursors, sleep, startStack, waitFor, type Stack,
} from './lib/harness.js';

const log = checkLogger('phase4-check');
const { record, print } = report('Phase 4 check: payment -> correct plan + dates; unpaid never activates (local, polling, mocked APIs)');
const tag = randomUUID().slice(0, 8);

const forms = new GhlFeed(tag);
const users = new PlexaiFeed(tag);
const payments = new StripeFeed(tag);
const stripe = mockServer(payments.handler);
const plexai = mockServer(users.handler);
const ghl = mockServer(forms.handler, ghlContactsApi);

async function main() {
  const prisma = getPrisma();
  const restoreCursors = await resetPollerCursors(prisma);
  const [stripePort, plexaiPort, ghlPort] = await Promise.all([listen(stripe.server), listen(plexai.server), listen(ghl.server)]);
  const email = `phase4+${tag}@example.com`;
  const contactId = `c_form_${tag}`;
  const planCalls = () => plexai.hits.filter((h) => h.method === 'POST' && /\/plan$/.test(h.path));
  let stack: Stack | undefined;
  try {
    stack = await startStack({
      tag,
      log,
      urls: { stripe: `http://127.0.0.1:${stripePort}`, plexai: `http://127.0.0.1:${plexaiPort}`, ghl: `http://127.0.0.1:${ghlPort}` },
      run: ['scheduler', 'billing', 'plexai-sync', 'ghl-sync'],
    });
    const queue = stack.queue;
    /** Wait until the poller stored the Stripe event and billing finished verifying it. */
    const verified = (stripeEventId: string) =>
      waitFor(async () => {
        const e = await prisma.event.findUnique({ where: { externalId: `stripe:${stripeEventId}` } });
        const state = e ? (await eventJobStates(queue, e.id))[QUEUES.billingVerifyPayment.name] : undefined;
        return state === 'completed' || state === 'failed' ? state : undefined;
      });

    // 1. GHL form signup (the form even names a plan). PlexAi user is created, pending payment.
    forms.submit({ contactId, email, name: 'Phase Four', phone: '+15145550000', plan: '1_year', language: 'en' });
    const plexaiUserId = await waitFor(async () => (await prisma.contactMap.findUnique({ where: { email } }))?.plexaiUserId);
    await waitFor(() => ghl.hits.find((h) => h.path === '/opportunities/upsert'));
    await sleep(2000);
    record(
      'unpaid form: user created, NOTHING activated',
      Boolean(plexaiUserId) && planCalls().length === 0 && (await prisma.subscription.count({ where: { email } })) === 0,
      `user ${plexaiUserId}, 0 subscriptions, 0 plan calls`,
    );

    // 2. A checkout event whose BODY claims "paid", but Stripe's API says unpaid -> nothing.
    const unpaid = checkoutSession(email, false, 'price_check_1y');
    payments.objects.set(unpaid.id, unpaid);
    const u = payments.emit('checkout.session.completed', { ...unpaid, status: 'complete', payment_status: 'paid' });
    const uState = await verified(u);
    record(
      'unpaid checkout (event says "paid"): nothing',
      uState === 'completed' && planCalls().length === 0 && (await prisma.subscription.count({ where: { email } })) === 0,
      `job ${uState}; Stripe API says unpaid; 0 subscriptions`,
    );

    // 3. Paid 1-year checkout: correct plan and dates reach PlexAi.
    const paidAtSec = Math.floor(Date.now() / 1000) - 60;
    const paid = checkoutSession(email, true, 'price_check_1y', paidAtSec);
    payments.objects.set(paid.id, paid);
    const p = payments.emit('checkout.session.completed', paid, paidAtSec);
    const call = await waitFor(() => planCalls()[0]);
    const pEvent = await prisma.event.findUnique({ where: { externalId: `stripe:${p}` } });
    const sub = await prisma.subscription.findFirst({ where: { email } });
    const startsAt = new Date(paidAtSec * 1000);
    const endsAt = addMonths(startsAt, 12);
    record('poller: Stripe event fetched + stored', pEvent?.type === 'checkout.session.completed', pEvent ? `Event ${pEvent.id} (${pEvent.externalId})` : 'not fetched');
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

    // 4. The poller re-reads the same event on every run (overlap window): no second period or activation.
    const pollsBefore = stripe.hits.filter((h) => h.path === '/events').length;
    await sleep(3000);
    const repolls = stripe.hits.filter((h) => h.path === '/events').length - pollsBefore;
    record(
      're-read payment: no double activation',
      repolls >= 2 && planCalls().length === 1 && (await prisma.subscription.count({ where: { email } })) === 1 && (await prisma.event.count({ where: { externalId: `stripe:${p}` } })) === 1,
      `${repolls} more polls, 1 Event, 1 period, 1 plan call`,
    );

    // 5. Our own activation, seen by the PlexAi poller, is not reported back as a "renewal".
    const renewed = await prisma.event.count({ where: { externalId: { startsWith: `plexai:renewed:${plexaiUserId}` } } });
    record('plexai poller: own activation not a renewal', renewed === 0, `${renewed} plan.renewed events`);

    // 6. Time passes: the period ends -> sweep (hourly in production) -> PlexAi expire + GHL tag.
    await prisma.subscription.update({ where: { id: sub!.id }, data: { endsAt: new Date(Date.now() - 1000) } });
    await queue.publish(QUEUES.billingExpirySweep, {});
    const expire = await waitFor(() => plexai.hits.find((h) => h.method === 'PATCH' && h.path === `/users/${plexaiUserId}/status` && h.body.action === 'expire'));
    const expiredTag = await waitFor(() => ghl.hits.find((h) => h.path === `/contacts/${contactId}/tags` && h.method === 'POST' && h.body.tags[0] === GHL_TAGS.expired));
    const after = await prisma.subscription.findUnique({ where: { id: sub!.id } });
    record('expiry: PlexAi expired + GHL tagged', Boolean(expire && expiredTag) && after?.status === 'expired', `status ${after?.status}, PATCH expire, +"${GHL_TAGS.expired}"`);
  } finally {
    await stack?.stop();
    await cleanup(prisma, tag, [email]);
    await restoreCursors();
    await Promise.all([closeServer(stripe.server), closeServer(plexai.server), closeServer(ghl.server)]);
    await disconnectPrisma();
    print();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
