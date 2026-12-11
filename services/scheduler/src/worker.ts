import { QUEUES, SCHEDULER_QUEUES, type QueueDef } from '@plexai-mw/queue';
import type { SchedulerConfig } from './config.js';
import type { SchedulerDeps } from './deps.js';
import { inactivityCheck } from './jobs/inactivity.js';
import { reconcile } from './jobs/reconcile.js';
import { pollGhl } from './pollers/ghl.js';
import { pollPlexai } from './pollers/plexai.js';
import { pollStripe } from './pollers/stripe.js';

/** Queues the scheduler runs, plus billing's expiry sweep which it only schedules. */
export const SCHEDULER_SERVICE_QUEUES: QueueDef[] = [...SCHEDULER_QUEUES, QUEUES.billingExpirySweep];

/**
 * Run the pollers and housekeeping jobs. Global concurrency 1 per queue: two runs of the same
 * poller never overlap, even with several scheduler replicas.
 */
export async function startScheduler(deps: SchedulerDeps) {
  const { queue } = deps;
  const one = { globalConcurrency: 1 };
  await queue.subscribe(QUEUES.schedulerPollGhl, async (_d, ctx) => void (await pollGhl(deps, ctx.log, ctx.signal)), one);
  await queue.subscribe(QUEUES.schedulerPollStripe, async (_d, ctx) => void (await pollStripe(deps, ctx.log, ctx.signal)), one);
  await queue.subscribe(QUEUES.schedulerPollPlexai, async (_d, ctx) => void (await pollPlexai(deps, ctx.log, ctx.signal)), one);
  await queue.subscribe(QUEUES.schedulerInactivityCheck, async (_d, ctx) => void (await inactivityCheck(deps, ctx.log)), one);
  await queue.subscribe(QUEUES.schedulerReconcile, async (_d, ctx) => void (await reconcile(deps, ctx.log, ctx.signal)), one);
}

/** The repeatable jobs, by scheduler id. Upserted on every boot, so changing a value here or in the env just updates them. */
export function schedulesFrom(config: SchedulerConfig) {
  const tz = config.SCHEDULE_TZ;
  return [
    { id: 'poll-ghl', queue: QUEUES.schedulerPollGhl, when: { everyMs: config.GHL_POLL_INTERVAL_SECONDS * 1000 } },
    { id: 'poll-stripe', queue: QUEUES.schedulerPollStripe, when: { everyMs: config.STRIPE_POLL_INTERVAL_SECONDS * 1000 } },
    { id: 'poll-plexai', queue: QUEUES.schedulerPollPlexai, when: { everyMs: config.PLEXAI_POLL_INTERVAL_SECONDS * 1000 } },
    { id: 'inactivity-check', queue: QUEUES.schedulerInactivityCheck, when: { pattern: config.INACTIVITY_CHECK_CRON, tz } },
    { id: 'reconcile', queue: QUEUES.schedulerReconcile, when: { pattern: config.RECONCILE_CRON, tz } },
    { id: 'expiry-sweep', queue: QUEUES.billingExpirySweep, when: { pattern: config.EXPIRY_SWEEP_CRON, tz } },
  ] as const;
}

export async function registerSchedules(deps: Pick<SchedulerDeps, 'queue'>, config: SchedulerConfig) {
  for (const s of schedulesFrom(config)) await deps.queue.schedule(s.queue as QueueDef, s.id, s.when, {});
}
