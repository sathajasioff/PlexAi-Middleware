import { QUEUES, type QueueDef, type SubscribeOptions } from '@plexai-mw/queue';
import type { BillingDeps } from './deps.js';
import { expirySweep, handleExpiry } from './jobs/handleExpiry.js';
import { handleRenewal } from './jobs/handleRenewal.js';
import { verifyPayment } from './jobs/verifyPayment.js';

/** Queues billing consumes. Jobs it publishes inside transactions go through the outbox. */
export const BILLING_QUEUES: QueueDef[] = [
  QUEUES.billingVerifyPayment,
  QUEUES.billingHandleRenewal,
  QUEUES.billingHandleExpiry,
  QUEUES.billingExpirySweep,
];

/** `billing.expirySweep` is scheduled hourly by the scheduler service; billing only runs it. */
export async function startBilling(deps: BillingDeps, options: SubscribeOptions = {}) {
  const { queue } = deps;
  await queue.subscribe(QUEUES.billingVerifyPayment, (d, ctx) => verifyPayment(deps, d, ctx), options);
  await queue.subscribe(QUEUES.billingHandleRenewal, (d, ctx) => handleRenewal(deps, d, ctx), options);
  await queue.subscribe(QUEUES.billingHandleExpiry, (d, ctx) => handleExpiry(deps, d, ctx), options);
  await queue.subscribe(QUEUES.billingExpirySweep, (d, ctx) => expirySweep(deps, d, ctx), { ...options, globalConcurrency: 1 });
}
