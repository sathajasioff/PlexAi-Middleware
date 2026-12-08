import { QUEUES, type QueueDef, type SubscribeOptions } from '@plexai-mw/queue';
import type { BillingDeps } from './deps.js';
import { expirySweep, handleExpiry } from './jobs/handleExpiry.js';
import { handleRenewal } from './jobs/handleRenewal.js';
import { verifyPayment } from './jobs/verifyPayment.js';

export const BILLING_QUEUES: QueueDef[] = [
  // consumed
  QUEUES.billingVerifyPayment,
  QUEUES.billingHandleRenewal,
  QUEUES.billingHandleExpiry,
  QUEUES.billingExpirySweep,
  // published inside transactions (must exist first)
  QUEUES.plexaiActivatePlan,
  QUEUES.plexaiUpdateStatus,
  QUEUES.ghlApplyTags,
  QUEUES.ghlUpdatePipeline,
  QUEUES.ghlUpdateCustomFields,
];

export async function startBilling(deps: BillingDeps, options: SubscribeOptions & { expiryCron?: string } = {}) {
  const { queue } = deps;
  await queue.subscribe(QUEUES.billingVerifyPayment, (d, ctx) => verifyPayment(deps, d, ctx), options);
  await queue.subscribe(QUEUES.billingHandleRenewal, (d, ctx) => handleRenewal(deps, d, ctx), options);
  await queue.subscribe(QUEUES.billingHandleExpiry, (d, ctx) => handleExpiry(deps, d, ctx), options);
  await queue.subscribe(QUEUES.billingExpirySweep, (d, ctx) => expirySweep(deps, d, ctx), options);
  if (options.expiryCron) await queue.schedule(QUEUES.billingExpirySweep, options.expiryCron, {});
}
