import type { PrismaClient } from '@plexai-mw/db';
import { describeError } from '@plexai-mw/queue';

/** Pollers with a cursor, plus the housekeeping jobs (which only record their runs). */
export type PollerName = 'ghl' | 'stripe' | 'plexai' | 'inactivity' | 'reconcile';
export const POLLERS = ['ghl', 'stripe', 'plexai'] as const satisfies readonly PollerName[];

export interface PollResult {
  /** Where the next run starts. Unchanged (or null) when nothing new was seen. */
  cursor: string | null;
  fetched: number;
  ingested: number;
}

/**
 * Run one poll: read the cursor, run `poll` with it, then store the new cursor and the outcome.
 * The cursor only moves after every item was stored, so a run that fails half-way is simply
 * repeated from the old cursor (the items it already stored are skipped as duplicates).
 */
export async function runPoll(
  prisma: PrismaClient,
  name: PollerName,
  poll: (cursor: string | null) => Promise<PollResult>,
  now: () => Date = () => new Date(),
): Promise<PollResult> {
  const row = await prisma.pollerCursor.upsert({
    where: { name },
    create: { name, lastRunAt: now() },
    update: { lastRunAt: now() },
  });
  try {
    const result = await poll(row.cursor);
    await prisma.pollerCursor.update({
      where: { name },
      data: {
        cursor: result.cursor ?? row.cursor,
        lastSuccessAt: now(),
        lastError: null,
        lastFetched: result.fetched,
        lastIngested: result.ingested,
      },
    });
    return result;
  } catch (err) {
    await prisma.pollerCursor
      .update({ where: { name }, data: { lastError: describeError(err) } })
      .catch(() => undefined);
    throw err;
  }
}

/** Where a time-based poll starts: the cursor minus the overlap, or the initial lookback. */
export function pollStart(cursor: Date | null, now: Date, overlapSeconds: number, initialLookbackHours: number): Date {
  if (!cursor) return new Date(now.getTime() - initialLookbackHours * 3_600_000);
  return new Date(cursor.getTime() - overlapSeconds * 1000);
}
