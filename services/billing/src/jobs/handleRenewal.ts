import type { JobData } from '@plexai-mw/contracts';
import type { JobContext } from '@plexai-mw/queue';
import type { BillingDeps } from '../deps.js';
import { loadStripeEvent, recordPaidPeriod } from '../subscriptions.js';

/**
 * `invoice.paid` for a recurring plan: a paid renewal adds the next period, starting when the
 * current one ends. The first invoice of a subscription is ignored here because its Checkout
 * Session (`checkout.session.completed`) already activated that period.
 */
export async function handleRenewal(deps: BillingDeps, data: JobData<'billing.handleRenewal'>, ctx: JobContext) {
  const event = await loadStripeEvent(deps, data.eventId);
  const v = await deps.stripe.verifyInvoice(event.objectId, ctx.signal);
  if (v.billingReason !== 'subscription_cycle') {
    ctx.log.info({ billingReason: v.billingReason }, 'invoice is not a renewal: ignored');
    return;
  }
  if (!v.paid) {
    ctx.log.warn({ reason: v.reason }, 'renewal invoice not paid: nothing extended');
    return;
  }
  await recordPaidPeriod(deps, v.payment, event.occurredAt, data.eventId, ctx);
}
