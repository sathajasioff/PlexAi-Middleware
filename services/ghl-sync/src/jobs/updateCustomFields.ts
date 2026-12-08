import type { JobData } from '@plexai-mw/contracts';
import type { JobContext } from '@plexai-mw/queue';
import { resolveContactId } from '../contacts.js';
import type { GhlSyncDeps } from '../deps.js';

/** Sync plan, dates, status, PlexAi user id... into contact custom fields (keys in GHL_FIELDS). */
export async function updateCustomFields(deps: GhlSyncDeps, data: JobData<'ghl.updateCustomFields'>, ctx: JobContext) {
  const contactId = await resolveContactId(deps, data, ctx.signal);
  await deps.ghl.updateCustomFields(contactId, data.fields, { signal: ctx.signal });
  ctx.log.info({ ghlContactId: contactId, fields: Object.keys(data.fields) }, 'ghl custom fields updated');
}
