import { prismaOutbox, type Prisma, type PrismaClient } from '@plexai-mw/db';
import type { QueueClient, QueueDef } from '@plexai-mw/queue';
import type { z } from 'zod';

export type EventSource = 'plexai' | 'ghl' | 'stripe';

export interface IngestInput<S extends z.ZodType> {
  source: EventSource;
  /** Provider-unique id, namespaced by source. Duplicates are not stored or enqueued again. */
  externalId: string;
  type: string;
  payload: Prisma.InputJsonValue;
  /** The job that processes the event. Without one the event is stored as `failed` (see `rejected`). */
  job?: { queue: QueueDef<S>; data: (eventId: string) => z.input<S> };
  /** Store the event as failed with this (redacted) reason, e.g. a form submission that can't be used. */
  rejected?: string;
}

export type IngestResult = { eventId: string; duplicate: boolean };

/**
 * Store the event and its job (through the outbox) in ONE transaction: either both happen or
 * neither does, so a crash can never leave a stored event without a job, nor a job without its
 * event. The outbox relay then pushes the job to Redis.
 */
export async function ingestEvent<S extends z.ZodType>(
  deps: { prisma: PrismaClient; queue: QueueClient },
  input: IngestInput<S>,
): Promise<IngestResult> {
  try {
    return await deps.prisma.$transaction(async (tx) => {
      const event = await tx.event.create({
        data: {
          externalId: input.externalId,
          source: input.source,
          type: input.type,
          payload: input.payload,
          ...(input.rejected ? { status: 'failed', lastError: input.rejected } : {}),
        },
        select: { id: true },
      });
      if (input.job && !input.rejected) {
        await deps.queue.publish(input.job.queue, input.job.data(event.id), { outbox: prismaOutbox(tx) });
      }
      return { eventId: event.id, duplicate: false };
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      const existing = await deps.prisma.event.findUnique({ where: { externalId: input.externalId }, select: { id: true } });
      if (existing) return { eventId: existing.id, duplicate: true };
    }
    throw err;
  }
}

/** The subset of `externalIds` already stored, in one query (so re-read items skip the insert). */
export async function existingExternalIds(prisma: PrismaClient, externalIds: string[]): Promise<Set<string>> {
  if (!externalIds.length) return new Set();
  const rows = await prisma.event.findMany({ where: { externalId: { in: externalIds } }, select: { externalId: true } });
  return new Set(rows.map((r) => r.externalId));
}

export function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code: unknown }).code === 'P2002';
}
