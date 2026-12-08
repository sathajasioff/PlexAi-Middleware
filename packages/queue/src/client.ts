import { PgBoss, type ConnectionOptions, type JobResult, type SendOptions, type WorkOptions } from 'pg-boss';
import type { z } from 'zod';
import { withLogContext, type Logger } from '@plexai-mw/logger';
import { describeError, isPermanentError } from './errors.js';
import { DEFAULT_ALERT_THROTTLE_SECONDS, DEFAULT_WARN_AFTER_ATTEMPTS, type MonitoringOptions } from './monitoring.js';
import type { QueueDef } from './policy.js';
import { QUEUES } from './queues.js';

/**
 * `db` enqueues inside an existing transaction (use `fromPrisma(tx)`), so the job is only created
 * if the transaction commits. Queues must already exist (`start([...])`) when using `db`.
 */
export type PublishOptions = Pick<SendOptions, 'id' | 'singletonKey' | 'singletonSeconds' | 'startAfter' | 'priority'> &
  ConnectionOptions;

export interface JobContext {
  jobId: string;
  queue: string;
  /** 0 on the first attempt, 1 on the first retry, ... */
  retryCount: number;
  /** Aborted when the job expires or the worker is stopping. */
  signal: AbortSignal;
  log: Logger;
}

export type JobHandler<S extends z.ZodType> = (data: z.output<S>, ctx: JobContext) => Promise<void>;

export interface SubscribeOptions {
  /** Jobs this process runs in parallel for this queue. Default 1. */
  concurrency?: number;
  /** How often to poll for new jobs, in seconds. Default 2. */
  pollingIntervalSeconds?: number;
}

export class InvalidJobPayloadError extends Error {
  /** Bad data stays bad: never retried. */
  readonly retryable = false;
  constructor(queue: string, public readonly issues: z.core.$ZodIssue[]) {
    super(`Invalid payload for queue "${queue}": ${issues.map((i) => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`);
    this.name = 'InvalidJobPayloadError';
  }
}

/** Postgres schema pg-boss uses unless `schema` is given (read directly by the admin API). */
export const DEFAULT_PGBOSS_SCHEMA = 'pgboss';

export interface QueueClientOptions {
  connectionString: string;
  logger: Logger;
  /** Postgres schema for pg-boss tables. Default "pgboss" (kept apart from Prisma's "public"). */
  schema?: string;
  /** Event status tracking and failure alerts for subscribed queues (workers turn this on). */
  monitoring?: MonitoringOptions;
}

/** Stored as a failed job's `output` (pg-boss), read by the admin API. */
export interface JobFailureOutput {
  error: string;
  permanent: boolean;
  /** Which attempt this was (1-based); pg-boss's retry_count can't tell after a manual retry. */
  attempt: number;
}

type Outcome = { kind: 'success' } | { kind: 'failure'; err: unknown; final: boolean; permanent: boolean };

/**
 * Thin wrapper around pg-boss that enforces the repo rules:
 * - every queue is declared with a payload schema and a retry policy (`defineQueue`)
 * - `publish` validates the payload before it is stored (rule 8)
 * - `subscribe` validates again, runs the handler with `eventId` in the log context, and lets a
 *   thrown error fail the attempt so pg-boss retries it with backoff
 * - with `monitoring`: keeps the job's Event status up to date, stops at once on errors that say
 *   retrying is pointless (`isPermanentError`), and alerts when a job keeps failing, fails for
 *   good, or recovers after a warning
 */
export class QueueClient {
  readonly boss: PgBoss;
  private readonly log: Logger;
  private readonly ready = new Set<string>();
  private readonly monitoring: MonitoringOptions;

  constructor(options: QueueClientOptions) {
    this.log = options.logger.child({ component: 'queue' });
    this.monitoring = options.monitoring ?? {};
    this.boss = new PgBoss({ connectionString: options.connectionString, schema: options.schema ?? DEFAULT_PGBOSS_SCHEMA });
    this.boss.on('error', (err) => this.log.error({ err }, 'pg-boss error'));
  }

  /** Start pg-boss (installs/migrates its schema on first run) and create or update `queues`. */
  async start(queues: readonly QueueDef[] = []): Promise<void> {
    await this.boss.start();
    for (const q of queues) await this.ensureQueue(q);
    this.log.info({ queues: queues.map((q) => q.name) }, 'queue client started');
  }

  async stop(options: { graceful?: boolean; timeoutMs?: number } = {}): Promise<void> {
    await this.boss.stop({ graceful: options.graceful ?? true, timeout: options.timeoutMs ?? 30_000 });
    this.log.info('queue client stopped');
  }

  /** Create the queue if missing, otherwise apply the current retry policy to it. Idempotent. */
  async ensureQueue(q: QueueDef): Promise<void> {
    if (this.ready.has(q.name)) return;
    const { retryDelayMax, ...rest } = q.policy;
    // pg-boss only accepts retryDelayMax together with retryBackoff (null clears it on update).
    const existing = await this.boss.getQueue(q.name);
    if (existing) await this.boss.updateQueue(q.name, { ...rest, retryDelayMax: rest.retryBackoff ? retryDelayMax : null });
    else await this.boss.createQueue(q.name, rest.retryBackoff ? { ...rest, retryDelayMax } : rest);
    this.ready.add(q.name);
  }

  /** Validate `data` and enqueue it. Returns the job id (null if deduplicated by singletonKey). */
  async publish<S extends z.ZodType>(
    q: QueueDef<S>,
    data: z.input<S>,
    options: PublishOptions = {},
  ): Promise<string | null> {
    const parsed = q.schema.safeParse(data);
    if (!parsed.success) throw new InvalidJobPayloadError(q.name, parsed.error.issues);
    if (!options.db) await this.ensureQueue(q);
    else if (!this.ready.has(q.name)) throw new Error(`Queue "${q.name}" must be started before a transactional publish`);
    const id = await this.boss.send(q.name, parsed.data as object, options);
    this.log.debug({ queue: q.name, jobId: id, eventId: eventIdOf(parsed.data) }, 'job published');
    return id;
  }

  /**
   * Run `q` on a cron schedule (UTC unless `tz`). Stored in Postgres: one schedule per queue, kept
   * by whichever instance is running, so calling this on every boot is safe and replicas don't
   * double-fire.
   */
  async schedule<S extends z.ZodType>(q: QueueDef<S>, cron: string, data: z.input<S>, options: { tz?: string } = {}): Promise<void> {
    const parsed = q.schema.safeParse(data);
    if (!parsed.success) throw new InvalidJobPayloadError(q.name, parsed.error.issues);
    await this.ensureQueue(q);
    await this.boss.schedule(q.name, cron, parsed.data as object, options.tz ? { tz: options.tz } : {});
    this.log.info({ queue: q.name, cron }, 'schedule set');
  }

  /** Process jobs from `q`. A thrown error fails the attempt and pg-boss retries per the policy. */
  async subscribe<S extends z.ZodType>(
    q: QueueDef<S>,
    handler: JobHandler<S>,
    options: SubscribeOptions = {},
  ): Promise<string> {
    await this.ensureQueue(q);
    // perJobResults: each job is settled explicitly, so a permanent error can fail the job for good
    // (no retries) while still leaving it `failed` in pg-boss, where the admin Retry can find it.
    // includeMetadata: the job's own retryLimit (a manual retry raises it by one).
    const workOptions = {
      batchSize: 1,
      localConcurrency: options.concurrency ?? 1,
      pollingIntervalSeconds: options.pollingIntervalSeconds ?? 2,
      perJobResults: true,
      includeMetadata: true,
    } as const satisfies WorkOptions;

    return this.boss.work<unknown, unknown, typeof workOptions>(q.name, workOptions, async (jobs) => {
      const results: JobResult[] = [];
      for (const job of jobs) {
        const context = {
          queue: q.name,
          jobId: job.id,
          attempt: job.retryCount + 1,
          eventId: eventIdOf(job.data),
        };
        const result = await withLogContext(context, async (): Promise<JobResult> => {
          const started = Date.now();
          const eventId = context.eventId;
          if (q.monitored && eventId) await this.quietly('mark event processing', () => this.monitoring.events?.markProcessing(eventId));
          let outcome: Outcome;
          try {
            const parsed = q.schema.safeParse(job.data);
            if (!parsed.success) throw new InvalidJobPayloadError(q.name, parsed.error.issues);
            await handler(parsed.data, {
              jobId: job.id,
              queue: q.name,
              retryCount: job.retryCount,
              signal: job.signal,
              log: this.log,
            });
            this.log.info({ ms: Date.now() - started }, 'job completed');
            outcome = { kind: 'success' };
          } catch (err) {
            const permanent = q.monitored && isPermanentError(err);
            const final = permanent || job.retryCount >= job.retryLimit;
            this.log[final ? 'error' : 'warn'](
              { err, ms: Date.now() - started, willRetry: !final, permanent },
              permanent ? 'job failed permanently, not retried' : final ? 'job failed, no retries left' : 'job failed, will retry',
            );
            outcome = { kind: 'failure', err, final, permanent };
          }

          if (q.monitored) await this.afterAttempt(q, job.retryCount, job.retryLimit, eventId, outcome);
          if (outcome.kind === 'success') return { id: job.id, status: 'completed' };
          // The redacted error is kept as the job's output (shown per job in the dashboard).
          // `deadletter` = fail now, skipping the remaining retries.
          const output: JobFailureOutput = { error: describeError(outcome.err), permanent: outcome.permanent, attempt: job.retryCount + 1 };
          return { id: job.id, status: outcome.permanent ? 'deadletter' : 'failed', output };
        });
        results.push(result);
      }
      return results;
    });
  }

  private async afterAttempt(q: QueueDef, retryCount: number, retryLimit: number, eventId: string | undefined, outcome: Outcome) {
    const { events, alerts } = this.monitoring;
    const attempt = retryCount + 1;
    const of = `${attempt} of ${retryLimit + 1}`;
    const ref = eventId ? `Event ${eventId}, attempt ${of}.` : `Attempt ${of}.`;
    const warnAfter = alerts?.warnAfterAttempts ?? DEFAULT_WARN_AFTER_ATTEMPTS;

    if (outcome.kind === 'success') {
      if (eventId) await this.quietly('mark event done', () => events?.markDone(eventId));
      // Only announce a recovery if this job's earlier failures produced a warning.
      if (alerts && retryCount >= warnAfter) {
        await this.alert('recovered', q, 'info', `${q.name} recovered`, `A job succeeded after ${retryCount} failed attempts. ${ref}`, eventId);
      }
      return;
    }

    const error = describeError(outcome.err);
    if (eventId) await this.quietly('record event failure', () => events?.recordFailure(eventId, error, outcome.final));
    if (!alerts) return;
    if (outcome.final) {
      const why = outcome.permanent ? 'failed and will not be retried (retrying cannot fix it)' : 'failed after all retries';
      await this.alert('failed', q, 'critical', `${q.name} ${why}`, `${error}\n${ref} Needs attention. Further failures on this queue within the alert window are not alerted again: check failed events.`, eventId);
    } else if (attempt === warnAfter) {
      await this.alert('failing', q, 'warning', `${q.name} is failing, still retrying`, `${error}\n${ref}`, eventId);
    }
  }

  /** Publish an alert, at most one per kind and queue per throttle window (pg-boss throttle). */
  private async alert(kind: string, q: QueueDef, severity: 'info' | 'warning' | 'critical', title: string, message: string, eventId?: string) {
    const throttleSeconds = this.monitoring.alerts?.throttleSeconds ?? DEFAULT_ALERT_THROTTLE_SECONDS;
    await this.quietly('publish alert', () =>
      this.publish(
        QUEUES.notificationSendAlert,
        { severity, title, message, eventId },
        { singletonKey: `${kind}:${q.name}`, singletonSeconds: throttleSeconds },
      ),
    );
  }

  /** Monitoring must never change a job's outcome: log and carry on if it fails. */
  private async quietly(what: string, fn: () => Promise<unknown> | undefined): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.log.error({ err }, `monitoring: ${what} failed`);
    }
  }
}

function eventIdOf(data: unknown): string | undefined {
  if (data && typeof data === 'object' && 'eventId' in data && typeof data.eventId === 'string') {
    return data.eventId;
  }
  return undefined;
}
