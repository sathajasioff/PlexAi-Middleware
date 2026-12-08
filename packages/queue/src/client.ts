import { PgBoss, type ConnectionOptions, type SendOptions, type WorkOptions } from 'pg-boss';
import type { z } from 'zod';
import { withLogContext, type Logger } from '@plexai-mw/logger';
import type { QueueDef } from './policy.js';

/**
 * `db` enqueues inside an existing transaction (use `fromPrisma(tx)`), so the job is only created
 * if the transaction commits. Queues must already exist (`start([...])`) when using `db`.
 */
export type PublishOptions = Pick<SendOptions, 'id' | 'singletonKey' | 'startAfter' | 'priority'> & ConnectionOptions;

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
  constructor(queue: string, public readonly issues: z.core.$ZodIssue[]) {
    super(`Invalid payload for queue "${queue}": ${issues.map((i) => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`);
    this.name = 'InvalidJobPayloadError';
  }
}

export interface QueueClientOptions {
  connectionString: string;
  logger: Logger;
  /** Postgres schema for pg-boss tables. Default "pgboss" (kept apart from Prisma's "public"). */
  schema?: string;
}

/**
 * Thin wrapper around pg-boss that enforces the repo rules:
 * - every queue is declared with a payload schema and a retry policy (`defineQueue`)
 * - `publish` validates the payload before it is stored (rule 8)
 * - `subscribe` validates again, runs the handler with `eventId` in the log context, and lets a
 *   thrown error fail the attempt so pg-boss retries it with backoff
 */
export class QueueClient {
  readonly boss: PgBoss;
  private readonly log: Logger;
  private readonly ready = new Set<string>();

  constructor(options: QueueClientOptions) {
    this.log = options.logger.child({ component: 'queue' });
    this.boss = new PgBoss({ connectionString: options.connectionString, schema: options.schema ?? 'pgboss' });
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
    const workOptions: WorkOptions = {
      batchSize: 1,
      localConcurrency: options.concurrency ?? 1,
      pollingIntervalSeconds: options.pollingIntervalSeconds ?? 2,
    };

    return this.boss.work<unknown>(q.name, workOptions, async (jobs) => {
      for (const job of jobs) {
        const context = {
          queue: q.name,
          jobId: job.id,
          attempt: job.retryCount + 1,
          eventId: eventIdOf(job.data),
        };
        await withLogContext(context, async () => {
          const started = Date.now();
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
          } catch (err) {
            const willRetry = job.retryCount < q.policy.retryLimit;
            this.log[willRetry ? 'warn' : 'error'](
              { err, ms: Date.now() - started, willRetry },
              willRetry ? 'job failed, will retry' : 'job failed, no retries left',
            );
            throw err;
          }
        });
      }
    });
  }
}

function eventIdOf(data: unknown): string | undefined {
  if (data && typeof data === 'object' && 'eventId' in data && typeof data.eventId === 'string') {
    return data.eventId;
  }
  return undefined;
}
