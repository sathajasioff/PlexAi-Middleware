import { QUEUES, type QueueDef } from '@plexai-mw/queue';
import type { PlexaiSyncDeps } from './deps.js';
import { activatePlan } from './jobs/activatePlan.js';
import { createUser } from './jobs/createUser.js';
import { updateStatus } from './jobs/updateStatus.js';

/** Queues this worker consumes. */
export const PLEXAI_SYNC_CONSUMES = [QUEUES.plexaiCreateUser, QUEUES.plexaiUpdateStatus, QUEUES.plexaiActivatePlan] as const;
/** Queues it publishes to inside a transaction, so they must exist before the first job. */
export const PLEXAI_SYNC_PUBLISHES = [QUEUES.ghlApplyTags, QUEUES.ghlUpdatePipeline, QUEUES.ghlUpdateCustomFields] as const;
export const PLEXAI_SYNC_QUEUES: QueueDef[] = [...PLEXAI_SYNC_CONSUMES, ...PLEXAI_SYNC_PUBLISHES];

export async function startPlexaiSync(deps: PlexaiSyncDeps, options: { concurrency?: number; pollingIntervalSeconds?: number } = {}) {
  await deps.queue.subscribe(QUEUES.plexaiCreateUser, (data, ctx) => createUser(deps, data, ctx), options);
  await deps.queue.subscribe(QUEUES.plexaiUpdateStatus, (data, ctx) => updateStatus(deps, data, ctx), options);
  await deps.queue.subscribe(QUEUES.plexaiActivatePlan, (data, ctx) => activatePlan(deps, data, ctx), options);
}
