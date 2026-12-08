import { findContactByEmail, linkContact } from '@plexai-mw/db';
import type { GhlSyncDeps } from './deps.js';

export interface ContactRef {
  email: string;
  ghlContactId?: string;
  name?: string;
  phone?: string | null;
}

/**
 * The GHL contact id for a job: the id it carries, else the one linked in ContactMap, else
 * upsert the contact in GHL by email and remember the link. Never creates a duplicate.
 */
export async function resolveContactId(deps: GhlSyncDeps, ref: ContactRef, signal?: AbortSignal): Promise<string> {
  if (ref.ghlContactId) return ref.ghlContactId;
  const known = await findContactByEmail(deps.prisma, ref.email);
  if (known?.ghlContactId) return known.ghlContactId;
  const { id } = await deps.ghl.upsertContact({ email: ref.email, name: ref.name, phone: ref.phone }, { signal });
  await linkContact(deps.prisma, { email: ref.email, ghlContactId: id });
  return id;
}
