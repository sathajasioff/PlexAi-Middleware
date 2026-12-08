import type { PrismaClient } from '@prisma/client';

/**
 * Event status writes used by the workers' queue monitoring (structurally matches
 * `EventStatusStore` in @plexai-mw/queue). Each write is one conditional UPDATE, so concurrent
 * jobs for the same Event can't move it backwards:
 *
 *   pending ──start──▶ processing ──success──▶ done ──start (fan-out job)──▶ processing ...
 *                          └──── final failure ───▶ failed   (sticky: only a replay resets it)
 *
 * An unknown event id updates nothing (e.g. a job published without a stored Event).
 */
export function prismaEventStatusStore(db: Pick<PrismaClient, 'event'>) {
  return {
    async markProcessing(eventId: string): Promise<void> {
      await db.event.updateMany({
        where: { id: eventId, status: { in: ['pending', 'processing', 'done'] } },
        data: { status: 'processing', attempts: { increment: 1 } },
      });
    },

    async markDone(eventId: string): Promise<void> {
      await db.event.updateMany({ where: { id: eventId, status: 'processing' }, data: { status: 'done' } });
    },

    async recordFailure(eventId: string, error: string, final: boolean): Promise<void> {
      await db.event.updateMany({
        where: { id: eventId, status: { not: 'failed' } },
        data: final ? { status: 'failed', lastError: error } : { lastError: error },
      });
    },
  };
}
