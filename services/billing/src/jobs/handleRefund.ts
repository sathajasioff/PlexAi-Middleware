import { GHL_TAGS } from '@plexai-mw/contracts';
import type { JobContext } from '@plexai-mw/queue';
import type { BillingDeps } from '../deps.js';
import { endAccess } from '../subscriptions.js';

/**
 * A FULL refund cancels the period it paid for and, unless another paid period covers the user,
 * suspends them in PlexAi and tags them in GHL. Partial refunds change nothing.
 */
export async function handleRefund(deps: BillingDeps, chargeId: string, eventId: string, ctx: JobContext) {
  const r = await deps.stripe.refund(chargeId, ctx.signal);
  if (!r.fullyRefunded) {
    ctx.log.info('partial refund: access unchanged');
    return;
  }
  const now = deps.now?.() ?? new Date();
  const ended = await deps.prisma.$transaction(async (tx) => {
    const rows = await tx.subscription.findMany({ where: { paymentRef: { in: r.paymentRefs }, status: 'active' } });
    if (!rows.length) return null;
    await tx.subscription.updateMany({ where: { id: { in: rows.map((x) => x.id) } }, data: { status: 'refunded' } });
    const revoked = await endAccess(deps, tx, rows, eventId, { action: 'suspend', status: 'refunded', tag: GHL_TAGS.refunded }, now);
    return { ids: rows.map((x) => x.id), revoked };
  });
  if (!ended) ctx.log.warn({ paymentRefs: r.paymentRefs }, 'refund for a payment with no active period: nothing to cancel');
  else ctx.log.info({ subscriptionIds: ended.ids, accessRevoked: ended.revoked }, 'refund applied');
}
