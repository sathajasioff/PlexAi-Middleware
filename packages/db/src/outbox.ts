import { Prisma, type PrismaClient } from '@prisma/client';

/** One outbox row as the relay needs it (structurally matches `OutboxRow` in @plexai-mw/queue). */
export interface OutboxRecord {
  id: string;
  queue: string;
  data: unknown;
}

/**
 * Writes outbox rows inside a transaction (structurally matches `OutboxSink` in @plexai-mw/queue):
 *
 *   await prisma.$transaction(async (tx) => {
 *     await tx.subscription.create(...);
 *     await queue.publish(QUEUES.plexaiActivatePlan, data, { outbox: prismaOutbox(tx) });
 *   });
 */
export function prismaOutbox(tx: Pick<PrismaClient, 'outbox'> | Prisma.TransactionClient) {
  return {
    async add(row: OutboxRecord): Promise<void> {
      await tx.outbox.create({ data: { id: row.id, queue: row.queue, data: row.data as Prisma.InputJsonValue } });
    },
  };
}

/** Claims, marks and inspects outbox rows (structurally matches `OutboxStore` in @plexai-mw/queue). */
export function prismaOutboxStore(db: PrismaClient) {
  return {
    /**
     * Lease up to `limit` unsent rows, oldest first. FOR UPDATE SKIP LOCKED lets several relays
     * (one per service) run at once without taking the same rows.
     */
    async claim(limit: number, leaseSeconds: number): Promise<OutboxRecord[]> {
      return db.$queryRaw<OutboxRecord[]>`
        UPDATE "Outbox" SET "claimedUntil" = now() + make_interval(secs => ${leaseSeconds})
        WHERE id IN (
          SELECT id FROM "Outbox"
          WHERE "sentAt" IS NULL AND ("claimedUntil" IS NULL OR "claimedUntil" < now())
          ORDER BY "createdAt"
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )
        RETURNING id, queue, data`;
    },

    async markSent(ids: string[]): Promise<void> {
      await db.outbox.updateMany({ where: { id: { in: ids } }, data: { sentAt: new Date(), claimedUntil: null, lastError: null } });
    },

    async markFailed(id: string, error: string): Promise<void> {
      await db.outbox.update({ where: { id }, data: { attempts: { increment: 1 }, lastError: error, claimedUntil: null } });
    },

    /** Rows still unsent `olderThanSeconds` after they were written (the reconcile job alerts on these). */
    async stuck(olderThanSeconds: number): Promise<{ count: number; oldest: Date | null; lastError: string | null }> {
      const where = { sentAt: null, createdAt: { lt: new Date(Date.now() - olderThanSeconds * 1000) } };
      const [count, oldest] = await Promise.all([
        db.outbox.count({ where }),
        db.outbox.findFirst({ where, orderBy: { createdAt: 'asc' }, select: { createdAt: true, lastError: true } }),
      ]);
      return { count, oldest: oldest?.createdAt ?? null, lastError: oldest?.lastError ?? null };
    },

    /** Delete rows sent more than `olderThanDays` ago (the jobs themselves live in Redis). */
    async prune(olderThanDays: number): Promise<number> {
      const { count } = await db.outbox.deleteMany({ where: { sentAt: { lt: new Date(Date.now() - olderThanDays * 86_400_000) } } });
      return count;
    },
  };
}
