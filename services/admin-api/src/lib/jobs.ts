import { ALL_QUEUES, type JobFailureOutput, type QueueClient } from '@plexai-mw/queue';

/** Queues whose jobs belong to an Event (all but the alert queue). */
export const EVENT_QUEUES = ALL_QUEUES.filter((q) => q.monitored);

export interface EventJob {
  queue: string;
  id: string;
  state: 'created' | 'retry' | 'active' | 'completed' | 'cancelled' | 'failed';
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

/** Every job pg-boss still holds for an Event (finished jobs are kept 30 days), oldest first. */
export async function findEventJobs(queue: QueueClient, eventId: string): Promise<EventJob[]> {
  const perQueue = await Promise.all(
    EVENT_QUEUES.map(async (q) => {
      const jobs = await queue.boss.findJobs<unknown>(q.name, { data: { eventId } });
      return jobs.map((j): EventJob => {
        const output = (j.state === 'failed' || j.state === 'retry' ? j.output : null) as Partial<JobFailureOutput> | null;
        // Attempts made so far: a failed attempt records its number; otherwise derive it from the state.
        const ran = typeof output?.attempt === 'number' ? output.attempt : j.state === 'created' || j.state === 'retry' ? j.retryCount : j.retryCount + 1;
        return {
          queue: q.name,
          id: j.id,
          state: j.state,
          attempts: ran,
          maxAttempts: j.retryLimit + 1,
          createdOn: j.createdOn.toISOString(),
          completedOn: j.completedOn?.toISOString() ?? null,
          error: typeof output?.error === 'string' ? output.error : null,
          permanent: output?.permanent === true,
        };
      });
    }),
  );
  return perQueue.flat().sort((a, b) => a.createdOn.localeCompare(b.createdOn));
}
