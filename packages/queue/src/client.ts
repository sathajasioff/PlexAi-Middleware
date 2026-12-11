import { randomUUID } from 'node:crypto';
import { Queue, UnrecoverableError, Worker, MetricsTime, type Job, type JobsOptions } from 'bullmq';
import { Redis } from 'ioredis';
import type { z } from 'zod';
import { withLogContext, type Logger } from '@plexai-mw/logger';
import { describeError, isPermanentError } from './errors.js';
import { DEFAULT_ALERT_THROTTLE_SECONDS, DEFAULT_WARN_AFTER_ATTEMPTS, type MonitoringOptions } from './monitoring.js';
import type { QueueDef } from './policy.js';
import { QUEUES } from './queues.js';

/** A row for the transactional outbox (see `OutboxSink`). */
export interface OutboxRow {
  id: string;
  queue: string;
  data: unknown;
}

/**
 * Writes an outbox row inside the caller's database transaction. Implemented by `prismaOutbox(tx)`
 * in `@plexai-mw/db`; defined here so this package does not depend on Prisma.
 */
export interface OutboxSink {
  add(row: OutboxRow): Promise<unknown>;
}

export interface PublishOptions {
  /**
   * Job id. A job with the same id that still exists in Redis is not added again, so a deterministic
   * id makes publishing idempotent. Must not contain ":" or be all digits (BullMQ rule).
   */
  jobId?: string;
  /** Run no earlier than this many milliseconds from now. */
  delayMs?: number;
  /** Drop this publish if another job with the same key was published less than `ttlSeconds` ago. */
  dedupe?: { key: string; ttlSeconds: number };
  /**
   * Write the job to the transactional outbox instead of Redis: it is only sent (by the outbox
   * relay) if the caller's transaction commits, and it is never lost if the process dies right
   * after the commit. Use this whenever a job is published together with a database change.
   */
  outbox?: OutboxSink;
}

export interface JobContext {
  jobId: string;
  queue: string;
  /** 0 on the first attempt, 1 on the first retry, ... */
  retryCount: number;
  /** Aborted when the attempt times out (`expireInSeconds`) or the worker is stopping. */
  signal: AbortSignal;
  log: Logger;
}

export type JobHandler<S extends z.ZodType> = (data: z.output<S>, ctx: JobContext) => Promise<void>;

export interface SubscribeOptions {
  /** Jobs this process runs in parallel for this queue. Default 1. */
  concurrency?: number;
  /**
   * Jobs run in parallel for this queue across all processes (stored in Redis). Use 1 for jobs
   * that must never overlap, such as the pollers.
   */
  globalConcurrency?: number;
}

export class InvalidJobPayloadError extends Error {
  /** Bad data stays bad: never retried. */
  readonly retryable = false;
  constructor(queue: string, public readonly issues: z.core.$ZodIssue[]) {
    super(`Invalid payload for queue "${queue}": ${issues.map((i) => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`);
    this.name = 'InvalidJobPayloadError';
  }
}

/** Redis key prefix for every BullMQ key (and the event -> jobs index) unless `prefix` is given. */
export const DEFAULT_QUEUE_PREFIX = 'plexai-mw';
/** How long the event -> jobs index is kept; a little longer than finished jobs are kept. */
const EVENT_INDEX_TTL_SECONDS = 31 * 24 * 3600;

export interface QueueClientOptions {
  redisUrl: string;
  logger: Logger;
  /** Redis key prefix. Default "plexai-mw". */
  prefix?: string;
  /** Event status tracking and failure alerts for subscribed queues (workers turn this on). */
  monitoring?: MonitoringOptions;
}

/** What the admin API shows for a failed job. */
export interface JobFailureOutput {
  /** Redacted error (see `describeError`). */
  error: string;
  /** True when it failed at once because retrying could not help. */
  permanent: boolean;
  /** Which attempt failed last (1-based). */
  attempt: number;
}

/** A job reference kept per Event, so the admin API can list the jobs an Event produced. */
export interface EventJobRef {
  queue: string;
  jobId: string;
}

type Outcome = { kind: 'success' } | { kind: 'failure'; err: unknown; final: boolean; permanent: boolean };

/**
 * Thin wrapper around BullMQ (Redis) that enforces the repo rules:
 * - every queue is declared with a payload schema and a retry policy (`defineQueue`)
 * - `publish` validates the payload before it is stored (rule 8), directly in Redis or, with
 *   `outbox`, in Postgres inside the caller's transaction
 * - `subscribe` validates again, runs the handler with `eventId` in the log context, and lets a
 *   thrown error fail the attempt so BullMQ retries it with capped exponential backoff
 * - with `monitoring`: keeps the job's Event status up to date, stops at once on errors that say
 *   retrying is pointless (`isPermanentError`), and alerts when a job keeps failing, fails for
 *   good, or recovers after a warning
 * - `schedule` registers repeatable jobs (BullMQ job schedulers), which replace cron
 */
export class QueueClient {
  readonly redis: Redis;
  readonly prefix: string;
  private readonly log: Logger;
  private readonly queues = new Map<string, Queue>();
  private readonly workers: Worker[] = [];
  private readonly monitoring: MonitoringOptions;

  constructor(options: QueueClientOptions) {
    this.log = options.logger.child({ component: 'queue' });
    this.monitoring = options.monitoring ?? {};
    this.prefix = options.prefix ?? DEFAULT_QUEUE_PREFIX;
    // maxRetriesPerRequest null: BullMQ workers wait for Redis to come back instead of erroring.
    // lazyConnect: constructing a client (e.g. in tests that only check validation) opens nothing.
    this.redis = new Redis(options.redisUrl, { maxRetriesPerRequest: null, lazyConnect: true });
    this.redis.on('error', (err) => this.log.error({ err: describeError(err) }, 'redis error'));
  }

  /** Connect to Redis and open `queues` so publishing to them needs no extra round trip. */
  async start(queues: readonly QueueDef[] = []): Promise<void> {
    if (this.redis.status === 'wait') await this.redis.connect();
    for (const q of queues) await this.queueFor(q).waitUntilReady();
    this.log.info({ queues: queues.map((q) => q.name) }, 'queue client started');
  }

  /** Stop the workers (letting running jobs finish unless `graceful` is false) and close Redis. */
  async stop(options: { graceful?: boolean; timeoutMs?: number } = {}): Promise<void> {
    const graceful = options.graceful ?? true;
    const closing = Promise.all([
      ...this.workers.map((w) => w.close(!graceful)),
      ...[...this.queues.values()].map((q) => q.close()),
    ]);
    const timeoutMs = options.timeoutMs ?? 30_000;
    await Promise.race([closing, new Promise((resolve) => setTimeout(resolve, timeoutMs).unref())]);
    this.workers.length = 0;
    this.queues.clear();
    if (this.redis.status !== 'end' && this.redis.status !== 'wait') await this.redis.quit().catch(() => this.redis.disconnect());
    this.log.info('queue client stopped');
  }

  /** The BullMQ queue behind `q` (opened on first use). For the admin API and tests. */
  queueFor(q: QueueDef | string): Queue {
    const name = typeof q === 'string' ? q : q.name;
    let queue = this.queues.get(name);
    if (!queue) {
      queue = new Queue(name, { connection: this.redis, prefix: this.prefix });
      queue.on('error', (err) => this.log.error({ err: describeError(err), queue: name }, 'queue error'));
      this.queues.set(name, queue);
    }
    return queue;
  }

  /**
   * Validate `data` and enqueue it. Returns the job id. With `outbox` the job is only written to
   * Postgres here; the outbox relay sends it after the transaction commits.
   */
  async publish<S extends z.ZodType>(q: QueueDef<S>, data: z.input<S>, options: PublishOptions = {}): Promise<string> {
    const parsed = q.schema.safeParse(data);
    if (!parsed.success) throw new InvalidJobPayloadError(q.name, parsed.error.issues);
    if (options.outbox) {
      const id = options.jobId ?? randomUUID();
      await options.outbox.add({ id, queue: q.name, data: parsed.data });
      this.log.debug({ queue: q.name, jobId: id, eventId: eventIdOf(parsed.data) }, 'job written to outbox');
      return id;
    }
    return this.enqueue(q, parsed.data, options);
  }

  /**
   * Add an already validated job to Redis and index it under its Event. Used by `publish` and the
   * outbox relay. Adding a job id that already exists is a no-op, so relaying a row twice is safe.
   */
  async enqueue(q: QueueDef, data: unknown, options: Omit<PublishOptions, 'outbox'> = {}): Promise<string> {
    const opts: JobsOptions = { ...this.jobOptions(q), jobId: options.jobId ?? randomUUID() };
    if (options.delayMs) opts.delay = options.delayMs;
    if (options.dedupe) opts.deduplication = { id: options.dedupe.key, ttl: options.dedupe.ttlSeconds * 1000 };
    const job = await this.queueFor(q).add(q.name, data, opts);
    const jobId = job.id ?? opts.jobId!;
    const eventId = eventIdOf(data);
    if (eventId) {
      const key = this.eventIndexKey(eventId);
      await this.redis.multi().sadd(key, `${q.name}|${jobId}`).expire(key, EVENT_INDEX_TTL_SECONDS).exec();
    }
    this.log.debug({ queue: q.name, jobId, eventId }, 'job published');
    return jobId;
  }

  /** The jobs published for an Event (newest index entries may point to jobs already removed). */
  async eventJobRefs(eventId: string): Promise<EventJobRef[]> {
    const members = await this.redis.smembers(this.eventIndexKey(eventId));
    return members.flatMap((m) => {
      const at = m.indexOf('|');
      return at > 0 ? [{ queue: m.slice(0, at), jobId: m.slice(at + 1) }] : [];
    });
  }

  /**
   * Run `q` repeatedly: every `everyMs`, or on a cron `pattern` (UTC unless `tz`). Stored in Redis
   * under `id`, so calling this on every boot is safe (it updates the schedule in place) and
   * replicas don't double-fire.
   */
  async schedule<S extends z.ZodType>(
    q: QueueDef<S>,
    id: string,
    when: { everyMs: number } | { pattern: string; tz?: string },
    data: z.input<S>,
  ): Promise<void> {
    const parsed = q.schema.safeParse(data);
    if (!parsed.success) throw new InvalidJobPayloadError(q.name, parsed.error.issues);
    const repeat = 'everyMs' in when ? { every: when.everyMs } : { pattern: when.pattern, tz: when.tz };
    const { jobId: _ignored, ...opts } = this.jobOptions(q);
    await this.queueFor(q).upsertJobScheduler(id, repeat, { name: q.name, data: parsed.data, opts });
    this.log.info({ queue: q.name, scheduler: id, ...repeat }, 'schedule set');
  }

  /** Process jobs from `q`. A thrown error fails the attempt and BullMQ retries it per the policy. */
  async subscribe<S extends z.ZodType>(q: QueueDef<S>, handler: JobHandler<S>, options: SubscribeOptions = {}): Promise<Worker> {
    const queue = this.queueFor(q);
    if (options.globalConcurrency) await queue.setGlobalConcurrency(options.globalConcurrency);
    const policy = q.policy;

    const worker = new Worker(
      q.name,
      async (job: Job, _token?: string, stopSignal?: AbortSignal) => {
        const attempts = job.opts.attempts ?? policy.retryLimit + 1;
        const retryCount = job.attemptsMade;
        const context = { queue: q.name, jobId: job.id, attempt: retryCount + 1, eventId: eventIdOf(job.data) };
        await withLogContext(context, async () => {
          const started = Date.now();
          const eventId = context.eventId;
          if (q.monitored && eventId) await this.quietly('mark event processing', () => this.monitoring.events?.markProcessing(eventId));
          const timeout = AbortSignal.timeout(policy.expireInSeconds * 1000);
          const signal = stopSignal ? AbortSignal.any([stopSignal, timeout]) : timeout;
          let outcome: Outcome;
          try {
            const parsed = q.schema.safeParse(job.data);
            if (!parsed.success) throw new InvalidJobPayloadError(q.name, parsed.error.issues);
            await raceAbort(handler(parsed.data, { jobId: job.id!, queue: q.name, retryCount, signal, log: this.log }), signal);
            this.log.info({ ms: Date.now() - started }, 'job completed');
            outcome = { kind: 'success' };
          } catch (err) {
            const permanent = q.monitored && isPermanentError(err);
            const final = permanent || retryCount + 1 >= attempts;
            this.log[final ? 'error' : 'warn'](
              { err, ms: Date.now() - started, willRetry: !final, permanent },
              permanent ? 'job failed permanently, not retried' : final ? 'job failed, no retries left' : 'job failed, will retry',
            );
            outcome = { kind: 'failure', err, final, permanent };
          }

          if (q.monitored) await this.afterAttempt(q, retryCount, attempts, eventId, outcome);
          if (outcome.kind === 'failure') {
            // Only the redacted error is stored on the job (failedReason); no stack trace is kept.
            // UnrecoverableError = fail now, skipping the remaining retries.
            const message = describeError(outcome.err);
            throw outcome.permanent ? new UnrecoverableError(message) : new Error(message);
          }
        });
      },
      {
        connection: this.redis,
        prefix: this.prefix,
        concurrency: options.concurrency ?? 1,
        metrics: { maxDataPoints: MetricsTime.ONE_WEEK },
        settings: { backoffStrategy: (attemptsMade, type) => this.backoffDelay(attemptsMade, type) },
      },
    );
    worker.on('error', (err) => this.log.error({ err: describeError(err), queue: q.name }, 'worker error'));
    this.workers.push(worker);
    await worker.waitUntilReady();
    return worker;
  }

  /** BullMQ options for every job on `q`, from its retry policy. */
  private jobOptions(q: QueueDef): JobsOptions {
    const p = q.policy;
    return {
      attempts: p.retryLimit + 1,
      backoff: p.retryBackoff
        ? { type: `capped-${p.retryDelay * 1000}-${p.retryDelayMax * 1000}` }
        : { type: 'fixed', delay: p.retryDelay * 1000 },
      removeOnComplete: { age: p.deleteAfterSeconds },
      removeOnFail: { age: p.deleteAfterSeconds },
      stackTraceLimit: 0,
    };
  }

  /**
   * Delay before retry number `attemptsMade`: base * 2^(n-1), capped, with +/-20% jitter so jobs
   * that failed together (an API outage) don't all retry at the same instant. BullMQ passes only
   * the backoff `type` to a custom strategy, so the type carries both numbers: `capped-<base>-<cap>`
   * in milliseconds.
   */
  private backoffDelay(attemptsMade: number, type?: string): number {
    const m = /^capped-(\d+)-(\d+)$/.exec(type ?? '');
    if (!m) return 10_000;
    const raw = Math.min(Number(m[1]) * 2 ** Math.max(0, attemptsMade - 1), Number(m[2]));
    return Math.round(raw * (0.8 + Math.random() * 0.4));
  }

  private eventIndexKey(eventId: string): string {
    return `${this.prefix}:event:${eventId}:jobs`;
  }

  private async afterAttempt(q: QueueDef, retryCount: number, attempts: number, eventId: string | undefined, outcome: Outcome) {
    const { events, alerts } = this.monitoring;
    const attempt = retryCount + 1;
    const of = `${attempt} of ${Math.max(attempts, attempt)}`;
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

  /** Publish an alert, at most one per kind and queue per throttle window (BullMQ deduplication). */
  private async alert(kind: string, q: QueueDef, severity: 'info' | 'warning' | 'critical', title: string, message: string, eventId?: string) {
    const throttleSeconds = this.monitoring.alerts?.throttleSeconds ?? DEFAULT_ALERT_THROTTLE_SECONDS;
    await this.quietly('publish alert', () =>
      this.publish(QUEUES.notificationSendAlert, { severity, title, message, eventId }, { dedupe: { key: `${kind}.${q.name}`, ttlSeconds: throttleSeconds } }),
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

/** The failure details of a failed BullMQ job, as the admin API shows them. */
export function jobFailure(job: Pick<Job, 'failedReason' | 'attemptsMade' | 'opts'>): JobFailureOutput {
  const attempts = job.opts.attempts ?? 1;
  return {
    error: job.failedReason,
    // A job that failed before using all its attempts was stopped by a permanent error.
    permanent: job.attemptsMade < attempts,
    attempt: job.attemptsMade,
  };
}

/** Reject as soon as `signal` aborts, so a handler that ignores the signal still times out. */
function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error && reason.name === 'TimeoutError') return new Error('Job timed out');
  return reason instanceof Error ? reason : new Error('Job aborted');
}

export function eventIdOf(data: unknown): string | undefined {
  if (data && typeof data === 'object' && 'eventId' in data && typeof data.eventId === 'string') {
    return data.eventId;
  }
  return undefined;
}
