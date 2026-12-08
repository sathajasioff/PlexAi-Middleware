import { GHL_TAGS } from '@plexai-mw/contracts';
import { QUEUES, type JobContext } from '@plexai-mw/queue';
import type { BillingDeps } from '../deps.js';

/**
 * A failed payment changes no access (a plan simply ends at `endsAt` if never paid). It tags the
 * GHL contact so marketing can follow up, after re-checking with Stripe that it is still failed.
 */
export async function handlePaymentFailed(
  deps: BillingDeps,
  kind: 'invoice' | 'payment_intent',
  objectId: string,
  eventId: string,
  ctx: JobContext,
) {
  const f = await deps.stripe.failedPayment(kind, objectId, ctx.signal);
  if (!f.failed) {
    ctx.log.info({ kind }, 'payment has since succeeded: nothing to do');
    return;
  }
  if (!f.email) {
    ctx.log.warn({ kind, reason: f.reason }, 'failed payment without a customer email: cannot tag in GHL');
    return;
  }
  await deps.queue.publish(QUEUES.ghlApplyTags, { eventId, email: f.email, add: [GHL_TAGS.paymentFailed] });
  ctx.log.info({ kind, reason: f.reason }, 'payment failed: GHL contact tagged');
}
