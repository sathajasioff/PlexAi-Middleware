import type { JobData } from '@plexai-mw/contracts';
import type { JobContext } from '@plexai-mw/queue';
import type { PlexaiSyncDeps } from '../deps.js';

/** Suspend / expire / reactivate a PlexAi user. Setting the same status twice is harmless. */
export async function updateStatus(deps: PlexaiSyncDeps, data: JobData<'plexai.updateStatus'>, ctx: JobContext) {
  const user = await deps.plexai.updateStatus(data.plexaiUserId, data.action, undefined, { signal: ctx.signal });
  ctx.log.info({ plexaiUserId: data.plexaiUserId, action: data.action, status: user.status }, 'plexai status updated');
}
