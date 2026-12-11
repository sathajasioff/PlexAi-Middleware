import { z } from 'zod';
import { GHL_FIELDS, GHL_PLAN_STATE_TAGS, GHL_STAGES, GHL_TAGS, type Plan } from '@plexai-mw/contracts';
import { findContactByEmail, prismaOutbox, type Prisma, type Subscription } from '@plexai-mw/db';
import { QUEUES, type JobContext } from '@plexai-mw/queue';
import type { BillingDeps } from './deps.js';
import { periodFor } from './periods.js';
import type { VerifiedPayment } from './providers/stripe.js';

type Tx = Prisma.TransactionClient;

/** The parts of a stored Stripe event billing reads (the poller validated it against the Events API schema). */
const StoredStripeEvent = z.looseObject({
  id: z.string(),
  type: z.string(),
  created: z.number().int().optional(),
  data: z.object({ object: z.looseObject({ id: z.string() }) }),
});

export async function loadStripeEvent(deps: BillingDeps, eventId: string) {
  const row = await deps.prisma.event.findUnique({ where: { id: eventId } });
  if (!row) throw new Error(`Event ${eventId} not found`);
  const event = StoredStripeEvent.parse(row.payload);
  // Stripe's own event time is the payment time; fall back to when we received it.
  const occurredAt = event.created ? new Date(event.created * 1000) : row.createdAt;
  return { type: event.type, objectId: event.data.object.id, occurredAt };
}

/** Another active period still gives the person access at `at`. */
export async function hasOtherCoverage(db: Tx | BillingDeps['prisma'], email: string, at: Date, excludeIds: string[]) {
  const other = await db.subscription.findFirst({
    where: { email, status: 'active', endsAt: { gt: at }, id: { notIn: excludeIds } },
    select: { id: true },
  });
  return Boolean(other);
}

/**
 * Record a verified paid period and activate it. Idempotent at every step:
 * - one row per `providerRef` (unique), so a replayed payment never adds time twice
 * - activation is enqueued once: setting `plexaiUserId` and publishing happen in one transaction
 * - the PlexAi call itself is keyed by the row id (`subscriptionId`)
 * Throws (-> job retry) while the PlexAi user is not created/linked yet; the payment is already
 * recorded by then.
 */
export async function recordPaidPeriod(deps: BillingDeps, payment: VerifiedPayment, paidAt: Date, eventId: string, ctx: JobContext) {
  const where = { provider_providerRef: { provider: payment.provider, providerRef: payment.providerRef } };
  let row = await deps.prisma.subscription.findUnique({ where });
  if (!row) {
    const current = await deps.prisma.subscription.findFirst({
      where: { email: payment.email, status: 'active', endsAt: { gt: paidAt } },
      orderBy: { endsAt: 'desc' },
    });
    const { startsAt, endsAt } = periodFor(payment.plan, paidAt, current?.endsAt);
    try {
      row = await deps.prisma.subscription.create({
        data: {
          email: payment.email,
          plan: payment.plan,
          status: 'active',
          startsAt,
          endsAt,
          provider: payment.provider,
          providerRef: payment.providerRef,
          providerSubscriptionId: payment.providerSubscriptionId,
          paymentRef: payment.paymentRef,
          amount: payment.amount,
          currency: payment.currency,
        },
      });
      ctx.log.info({ subscriptionId: row.id, plan: row.plan, startsAt, endsAt }, 'paid period recorded');
    } catch (err) {
      if ((err as { code?: string }).code !== 'P2002') throw err;
      row = await deps.prisma.subscription.findUniqueOrThrow({ where }); // concurrent duplicate
    }
  }

  if (row.status !== 'active') {
    ctx.log.warn({ subscriptionId: row.id, status: row.status }, 'period is not active (e.g. refunded): not activating');
    return row;
  }
  if (row.plexaiUserId) {
    ctx.log.info({ subscriptionId: row.id }, 'activation already enqueued');
    return row;
  }

  const link = await findContactByEmail(deps.prisma, payment.email);
  if (!link?.plexaiUserId) {
    // Usually the GHL signup job is still running. If it never comes, retries run out and the
    // event fails visibly (Phase 5 alert): a paid user with no PlexAi account needs a human.
    throw new Error(`No PlexAi user linked to the paying email yet (subscription ${row.id}); will retry`);
  }
  const plexaiUserId = link.plexaiUserId;
  const ghlContactId = link.ghlContactId ?? payment.ghlContactId;

  await deps.prisma.$transaction(async (tx) => {
    const claimed = await tx.subscription.updateMany({ where: { id: row.id, plexaiUserId: null }, data: { plexaiUserId } });
    if (claimed.count === 0) return; // a concurrent run got here first
    const outbox = prismaOutbox(tx);
    await deps.queue.publish(
      QUEUES.plexaiActivatePlan,
      {
        eventId,
        subscriptionId: row.id,
        plexaiUserId,
        plan: row.plan as Plan,
        startsAt: row.startsAt!.toISOString(),
        endsAt: row.endsAt!.toISOString(),
        paymentRef: row.paymentRef ?? undefined,
      },
      { outbox },
    );
    await publishGhlState(deps, tx, { eventId, email: row.email, ghlContactId }, {
      tag: GHL_TAGS.customer(row.plan as Plan),
      stage: GHL_STAGES.customer,
      fields: {
        [GHL_FIELDS.plan]: row.plan,
        [GHL_FIELDS.planEndsAt]: row.endsAt!.toISOString(),
        [GHL_FIELDS.plexaiStatus]: 'active',
      },
    });
  });
  ctx.log.info({ subscriptionId: row.id, plexaiUserId }, 'plan activation enqueued');
  return row;
}

/**
 * Set the contact's plan-state tag (removing the other plan-state tags), optionally move the
 * pipeline stage and update fields. Runs inside the caller's transaction.
 */
export async function publishGhlState(
  deps: BillingDeps,
  tx: Tx,
  ref: { eventId: string; email: string; ghlContactId?: string | null },
  state: { tag: string; stage?: string; fields?: Record<string, string | null> },
) {
  const outbox = prismaOutbox(tx);
  const contact = { eventId: ref.eventId, email: ref.email, ghlContactId: ref.ghlContactId ?? undefined };
  await deps.queue.publish(
    QUEUES.ghlApplyTags,
    { ...contact, add: [state.tag], remove: GHL_PLAN_STATE_TAGS.filter((t) => t !== state.tag) },
    { outbox },
  );
  if (state.stage) await deps.queue.publish(QUEUES.ghlUpdatePipeline, { ...contact, stage: state.stage }, { outbox });
  if (state.fields) await deps.queue.publish(QUEUES.ghlUpdateCustomFields, { ...contact, fields: state.fields }, { outbox });
}

/** End access for a period's owner (expiry or refund), unless another paid period covers them. */
export async function endAccess(
  deps: BillingDeps,
  tx: Tx,
  rows: Subscription[],
  eventId: string,
  outcome: { action: 'expire' | 'suspend'; status: 'expired' | 'refunded'; tag: string; stage?: string },
  at: Date,
): Promise<boolean> {
  const email = rows[0].email;
  if (await hasOtherCoverage(tx, email, at, rows.map((r) => r.id))) return false;
  const link = await findContactByEmail(tx, email);
  const plexaiUserId = rows.find((r) => r.plexaiUserId)?.plexaiUserId ?? link?.plexaiUserId;
  if (plexaiUserId) {
    await deps.queue.publish(QUEUES.plexaiUpdateStatus, { eventId, plexaiUserId, action: outcome.action }, { outbox: prismaOutbox(tx) });
  }
  await publishGhlState(deps, tx, { eventId, email, ghlContactId: link?.ghlContactId }, {
    tag: outcome.tag,
    stage: outcome.stage,
    fields: { [GHL_FIELDS.plexaiStatus]: outcome.status },
  });
  return true;
}
