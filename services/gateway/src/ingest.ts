import type { Prisma, PrismaClient } from '@plexai-mw/db';
import { fromPrisma, type QueueClient, type QueueDef } from '@plexai-mw/queue';
import type { z } from 'zod';

export interface IngestInput<S extends z.ZodType> {
  source: 'plexai' | 'ghl' | 'stripe';
  /** Provider-unique id, namespaced by source. Duplicates are not stored or enqueued again. */
  externalId: string;
  type: string;
  payload: Prisma.InputJsonValue;
  job: { queue: QueueDef<S>; data: (eventId: string) => z.input<S> };
}

export type IngestResult = { eventId: string; duplicate: boolean };

/**
 * Store the event and enqueue its job in ONE transaction: either both happen or neither does.
 * A crash between the two can therefore never leave a stored event without a job (which a
 * provider retry could not fix, because the retry would be dropped as a duplicate).
 */
export async function ingestEvent<S extends z.ZodType>(
  deps: { prisma: PrismaClient; queue: QueueClient },
  input: IngestInput<S>,
): Promise<IngestResult> {
  try {
    return await deps.prisma.$transaction(async (tx) => {
      const event = await tx.event.create({
        data: { externalId: input.externalId, source: input.source, type: input.type, payload: input.payload },
        select: { id: true },
      });
      await deps.queue.publish(input.job.queue, input.job.data(event.id), { db: fromPrisma(tx) });
      return { eventId: event.id, duplicate: false };
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      const existing = await deps.prisma.event.findUnique({
        where: { externalId: input.externalId },
        select: { id: true },
      });
      if (existing) return { eventId: existing.id, duplicate: true };
    }
    throw err;
  }
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code: unknown }).code === 'P2002';
}
