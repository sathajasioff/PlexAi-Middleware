import type { ContactMap, Prisma, PrismaClient } from '@prisma/client';

// ContactMap links one person across systems: email <-> PlexAi user id <-> GHL contact id.
// It is how jobs avoid creating duplicates (CLAUDE.md rule 4). All three columns are unique.

type Db = PrismaClient | Prisma.TransactionClient;

export interface ContactLink {
  email: string;
  plexaiUserId?: string | null;
  ghlContactId?: string | null;
}

/**
 * An id is already linked to a different person. Not resolved automatically, because it usually
 * means an email changed in one system: a human has to decide which link is right.
 */
export class ContactConflictError extends Error {
  /** Retrying cannot fix it: the job stops and alerts at once (see @plexai-mw/queue isPermanentError). */
  readonly retryable = false;
  constructor(readonly field: 'plexaiUserId' | 'ghlContactId', readonly existingMapId: string) {
    super(`ContactMap conflict: ${field} is already linked to another contact (ContactMap ${existingMapId})`);
    this.name = 'ContactConflictError';
  }
}

/**
 * Create or complete the link for `email`. Ids already set are never overwritten with different
 * ones; missing ids are filled in. Idempotent. Run inside the caller's transaction when the link
 * must commit together with other writes (e.g. enqueued jobs).
 */
export async function linkContact(db: Db, link: ContactLink): Promise<ContactMap> {
  const email = link.email.trim().toLowerCase();
  const existing = await db.contactMap.findUnique({ where: { email } });

  const data: { plexaiUserId?: string; ghlContactId?: string } = {};
  for (const field of ['plexaiUserId', 'ghlContactId'] as const) {
    const value = link[field];
    if (!value) continue;
    const current = existing?.[field];
    if (current === value) continue;
    if (current) throw new ContactConflictError(field, existing!.id);
    const other = await db.contactMap.findFirst({
      where: { [field]: value } as Prisma.ContactMapWhereInput,
      select: { id: true },
    });
    if (other) throw new ContactConflictError(field, other.id);
    data[field] = value;
  }

  if (!existing) return db.contactMap.create({ data: { email, ...data } });
  if (Object.keys(data).length === 0) return existing;
  return db.contactMap.update({ where: { id: existing.id }, data });
}

export function findContactByEmail(db: Db, email: string): Promise<ContactMap | null> {
  return db.contactMap.findUnique({ where: { email: email.trim().toLowerCase() } });
}

export function findContactByPlexaiUserId(db: Db, plexaiUserId: string): Promise<ContactMap | null> {
  return db.contactMap.findUnique({ where: { plexaiUserId } });
}
