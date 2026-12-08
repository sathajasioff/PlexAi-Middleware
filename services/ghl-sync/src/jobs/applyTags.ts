import type { JobData } from '@plexai-mw/contracts';
import type { JobContext } from '@plexai-mw/queue';
import { resolveContactId } from '../contacts.js';
import type { GhlSyncDeps } from '../deps.js';

/** Add / remove tags (e.g. "plexai - pending payment"). Both are no-ops when already applied. */
export async function applyTags(deps: GhlSyncDeps, data: JobData<'ghl.applyTags'>, ctx: JobContext) {
  const contactId = await resolveContactId(deps, data, ctx.signal);
  await deps.ghl.addTags(contactId, data.add, { signal: ctx.signal });
  await deps.ghl.removeTags(contactId, data.remove, { signal: ctx.signal });
  ctx.log.info({ ghlContactId: contactId, add: data.add, remove: data.remove }, 'ghl tags applied');
}
