import type { JobData } from '@plexai-mw/contracts';
import type { JobContext } from '@plexai-mw/queue';
import type { PlexaiSyncDeps } from '../deps.js';

/**
 * Activate / extend a 6-month or 1-year plan. Only billing publishes this job, and only after a
 * payment verified with Stripe (CLAUDE.md rule 5). Safe to repeat: PlexAi must not extend twice
 * for the same `subscriptionId`, which is also sent as the Idempotency-Key.
 */
export async function activatePlan(deps: PlexaiSyncDeps, data: JobData<'plexai.activatePlan'>, ctx: JobContext) {
  const user = await deps.plexai.activatePlan(
    data.plexaiUserId,
    { plan: data.plan, startsAt: data.startsAt, endsAt: data.endsAt, subscriptionId: data.subscriptionId, paymentRef: data.paymentRef },
    { idempotencyKey: data.subscriptionId, signal: ctx.signal },
  );
  ctx.log.info({ plexaiUserId: data.plexaiUserId, subscriptionId: data.subscriptionId, plan: data.plan, status: user.status }, 'plexai plan activated');
}
