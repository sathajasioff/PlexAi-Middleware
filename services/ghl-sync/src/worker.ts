import { QUEUES, type QueueClient, type QueueDef, type SubscribeOptions } from '@plexai-mw/queue';
import type { GhlSyncDeps } from './deps.js';
import { applyTags } from './jobs/applyTags.js';
import { handlePlexaiEvent } from './jobs/handlePlexaiEvent.js';
import { updateCustomFields } from './jobs/updateCustomFields.js';
import { updatePipeline } from './jobs/updatePipeline.js';
import { upsertContact } from './jobs/upsertContact.js';

export const GHL_SYNC_QUEUES: QueueDef[] = [
  QUEUES.ghlUpsertContact,
  QUEUES.ghlApplyTags,
  QUEUES.ghlUpdatePipeline,
  QUEUES.ghlUpdateCustomFields,
  QUEUES.ghlHandlePlexaiEvent,
];

/** Subscribe to every ghl.* queue. All GHL calls share one rate limiter (inside `deps.ghl`). */
export async function startGhlSync(deps: GhlSyncDeps & { queue: QueueClient }, options: SubscribeOptions = {}) {
  const { queue } = deps;
  await queue.subscribe(QUEUES.ghlUpsertContact, (d, ctx) => upsertContact(deps, d, ctx), options);
  await queue.subscribe(QUEUES.ghlApplyTags, (d, ctx) => applyTags(deps, d, ctx), options);
  await queue.subscribe(QUEUES.ghlUpdatePipeline, (d, ctx) => updatePipeline(deps, d, ctx), options);
  await queue.subscribe(QUEUES.ghlUpdateCustomFields, (d, ctx) => updateCustomFields(deps, d, ctx), options);
  await queue.subscribe(QUEUES.ghlHandlePlexaiEvent, (d, ctx) => handlePlexaiEvent(deps, d, ctx), options);
}
