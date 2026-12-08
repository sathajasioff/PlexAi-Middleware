import type { JobData } from '@plexai-mw/contracts';
import { linkContact } from '@plexai-mw/db';
import type { JobContext } from '@plexai-mw/queue';
import type { GhlSyncDeps } from '../deps.js';

/** Create or update a GHL contact by email (GHL upsert) and record the link in ContactMap. */
export async function upsertContact(deps: GhlSyncDeps, data: JobData<'ghl.upsertContact'>, ctx: JobContext) {
  const { id, isNew } = await deps.ghl.upsertContact(
    { email: data.email, name: data.name, phone: data.phone },
    { signal: ctx.signal },
  );
  await linkContact(deps.prisma, { email: data.email, ghlContactId: data.ghlContactId ?? id });
  ctx.log.info({ ghlContactId: id, isNew }, 'ghl contact upserted');
}
