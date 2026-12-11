import type { PrismaClient } from '@plexai-mw/db';
import { ALL_QUEUES, jobFailure, type QueueClient } from '@plexai-mw/queue';

/** Queues whose jobs belong to an Event (all but the alert queue). */
export const EVENT_QUEUES = ALL_QUEUES.filter((q) => q.monitored);
const EVENT_QUEUE_NAMES = new Set(EVENT_QUEUES.map((q) => q.name));

export interface EventJob {
  queue: string;
  id: string;
  /** created: waiting to run (or still in the outbox); retry: failed, waiting for its next attempt. */
  state: 'created' | 'retry' | 'active' | 'completed' | 'failed';
  /** Attempts so far (a job not yet run has 0). */
  attempts: number;
  maxAttempts: number;
  createdOn: string;
  completedOn: string | null;
  /** Redacted error of the last failed attempt (failed / retry jobs). */
  error: string | null;
  /** True when the job failed at once because retrying could not help. */
  permanent: boolean;
}

/**
 * Every job of an Event, oldest first: the jobs in Redis (from the event -> jobs index; finished
 * jobs are kept 30 days) plus any still waiting in the outbox.
 */
export async function findEventJobs(queue: QueueClient, prisma: PrismaClient, eventId: string): Promise<EventJob[]> {
  // Alerts about the event are indexed under it too, but are not part of its work.
  const refs = (await queue.eventJobRefs(eventId)).filter((r) => EVENT_QUEUE_NAMES.has(r.queue));
  const inRedis = await Promise.all(
    refs.map(async (ref): Promise<EventJob | null> => {
      const job = await queue.queueFor(ref.queue).getJob(ref.jobId);
      if (!job) return null;
      const raw = await job.getState();
      const ranBefore = job.attemptsStarted > 0;
      const state: EventJob['state'] =
        raw === 'completed' || raw === 'failed' || raw === 'active' ? raw : ranBefore ? 'retry' : 'created';
      const failure = state === 'failed' || state === 'retry' ? jobFailure(job) : null;
      return {
        queue: ref.queue,
        id: ref.jobId,
        state,
        attempts: job.attemptsStarted,
        // A job waiting to run again after a manual retry gets one attempt more than its policy.
        maxAttempts: Math.max(job.opts.attempts ?? 1, state === 'retry' || state === 'created' ? job.attemptsStarted + 1 : job.attemptsStarted),
        createdOn: new Date(job.timestamp).toISOString(),
        completedOn: state === 'completed' || state === 'failed' ? new Date(job.finishedOn ?? job.timestamp).toISOString() : null,
        error: failure?.error || null,
        permanent: state === 'failed' && failure?.permanent === true,
      };
    }),
  );
  const found = new Set(refs.map((r) => r.jobId));
  const pending = await prisma.outbox.findMany({
    where: { sentAt: null, data: { path: ['eventId'], equals: eventId } },
    select: { id: true, queue: true, createdAt: true },
  });
  const inOutbox = pending
    .filter((row) => !found.has(row.id) && EVENT_QUEUE_NAMES.has(row.queue))
    .map((row): EventJob => {
      const def = ALL_QUEUES.find((q) => q.name === row.queue);
      return {
        queue: row.queue,
        id: row.id,
        state: 'created',
        attempts: 0,
        maxAttempts: def ? def.policy.retryLimit + 1 : 1,
        createdOn: row.createdAt.toISOString(),
        completedOn: null,
        error: null,
        permanent: false,
      };
    });
  return [...inRedis.filter((j): j is EventJob => j !== null), ...inOutbox].sort((a, b) => a.createdOn.localeCompare(b.createdOn));
}
