import type { JobData } from '@plexai-mw/contracts';
import { QUEUES, type JobContext } from '@plexai-mw/queue';
import type { BillingDeps } from '../deps.js';
import { loadStripeEvent, recordPaidPeriod } from '../subscriptions.js';
import { handlePaymentFailed } from './handlePaymentFailed.js';
import { handleRefund } from './handleRefund.js';

/**
 * Entry point for every stored Stripe event (`billing.verifyPayment {eventId}`, from the Stripe
 * poller). The event body only tells us WHICH object to look at; the object is re-fetched from Stripe and checked
 * before anything is activated.
 */
export async function verifyPayment(deps: BillingDeps, data: JobData<'billing.verifyPayment'>, ctx: JobContext) {
  const event = await loadStripeEvent(deps, data.eventId);
  switch (event.type) {
    case 'checkout.session.completed': {
      const v = await deps.stripe.verifyCheckoutSession(event.objectId, ctx.signal);
      if (!v.paid) {
        ctx.log.info({ reason: v.reason }, 'checkout not paid: nothing activated');
        return;
      }
      await recordPaidPeriod(deps, v.payment, event.occurredAt, data.eventId, ctx);
      return;
    }
    case 'invoice.paid':
      // Renewals have their own job (and retry budget); the invoice is verified there.
      await deps.queue.publish(QUEUES.billingHandleRenewal, { eventId: data.eventId }, { jobId: `renewal-${data.eventId}` });
      return;
    case 'invoice.payment_failed':
      return handlePaymentFailed(deps, 'invoice', event.objectId, data.eventId, ctx);
    case 'payment_intent.payment_failed':
      return handlePaymentFailed(deps, 'payment_intent', event.objectId, data.eventId, ctx);
    case 'charge.refunded':
      return handleRefund(deps, event.objectId, data.eventId, ctx);
    default:
      ctx.log.warn({ type: event.type }, 'unhandled Stripe event type: ignored');
  }
}
