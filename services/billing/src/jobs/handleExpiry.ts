import { GHL_STAGES, GHL_TAGS, type JobData } from '@plexai-mw/contracts';
import { QUEUES, type JobContext } from '@plexai-mw/queue';
import type { BillingDeps } from '../deps.js';
import { endAccess } from '../subscriptions.js';

/**
 * Expire one period once `endsAt` has passed. If no other paid period covers the user (renewal,
 * early re-purchase), PlexAi is told to expire them and GHL is tagged. Idempotent: a period that
 * is no longer `active` is left alone.
 */
export async function handleExpiry(deps: BillingDeps, data: JobData<'billing.handleExpiry'>, ctx: JobContext) {
  const now = deps.now?.() ?? new Date();
  const result = await deps.prisma.$transaction(async (tx) => {
    const row = await tx.subscription.findUnique({ where: { id: data.subscriptionId } });
    if (!row || row.status !== 'active' || !row.endsAt || row.endsAt > now) return null;
    await tx.subscription.update({ where: { id: row.id }, data: { status: 'expired' } });
    // No external event caused this: record an internal event so the follow-up jobs (and the dashboard)
    // have an event id to correlate with. One per period.
    const event = await tx.event.upsert({
      where: { externalId: `billing:expired:${row.id}` },
      create: {
        externalId: `billing:expired:${row.id}`,
        source: 'billing',
        type: 'plan.expired',
        payload: { subscriptionId: row.id, email: row.email, plan: row.plan, endsAt: row.endsAt.toISOString() },
      },
      update: {},
    });
    const revoked = await endAccess(deps, tx, [row], event.id, { action: 'expire', status: 'expired', tag: GHL_TAGS.expired, stage: GHL_STAGES.expired }, now);
    return { revoked, eventId: event.id };
  });
  if (!result) ctx.log.info({ subscriptionId: data.subscriptionId }, 'period not due or already handled');
  else ctx.log.info({ subscriptionId: data.subscriptionId, ...result }, result.revoked ? 'plan expired' : 'period ended, user still covered by another period');
}

/** Cron: enqueue `handleExpiry` for every active period past its end date. */
export async function expirySweep(deps: BillingDeps, _data: JobData<'billing.expirySweep'>, ctx: JobContext) {
  const now = deps.now?.() ?? new Date();
  const due = await deps.prisma.subscription.findMany({
    where: { status: 'active', endsAt: { lte: now } },
    select: { id: true },
    orderBy: { endsAt: 'asc' },
    take: 500,
  });
  for (const { id } of due) await deps.queue.publish(QUEUES.billingHandleExpiry, { subscriptionId: id });
  if (due.length) ctx.log.info({ count: due.length }, 'expiries enqueued');
}
