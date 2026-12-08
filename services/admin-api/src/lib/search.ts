import { Prisma, type PrismaClient } from '@plexai-mw/db';

/** Most matching events a text search considers (newest first). */
export const SEARCH_CAP = 1000;

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * Event ids matching a free-text query: event id, external id, or anything in the payload. When
 * the query names a contact (email, PlexAi user id or GHL contact id), the contact's other ids are
 * searched too, so an email finds the PlexAi webhooks (which only carry the user id).
 */
export async function searchEventIds(prisma: PrismaClient, query: string): Promise<string[]> {
  const q = query.trim();
  const contact = await prisma.contactMap.findFirst({
    where: { OR: [{ email: q.toLowerCase() }, { plexaiUserId: q }, { ghlContactId: q }] },
  });
  const terms = [...new Set([q, contact?.email, contact?.plexaiUserId, contact?.ghlContactId].filter((t): t is string => Boolean(t)))];
  const patterns = terms.map((t) => `%${escapeLike(t)}%`);
  const rows = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT id FROM "Event"
    WHERE id = ${q} OR "externalId" ILIKE ANY(${patterns}::text[]) OR payload::text ILIKE ANY(${patterns}::text[])
    ORDER BY "createdAt" DESC
    LIMIT ${SEARCH_CAP}`);
  return rows.map((r) => r.id);
}

/** All string values in a JSON value (depth- and count-limited), to find the contact it is about. */
export function stringsIn(value: unknown, out: Set<string> = new Set(), depth = 0): Set<string> {
  if (out.size >= 200 || depth > 6) return out;
  if (typeof value === 'string') {
    if (value.length > 0 && value.length <= 320) out.add(value);
  } else if (Array.isArray(value)) {
    for (const v of value) stringsIn(v, out, depth + 1);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) stringsIn(v, out, depth + 1);
  }
  return out;
}
