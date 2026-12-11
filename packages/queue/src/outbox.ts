import type { Logger } from '@plexai-mw/logger';
import type { OutboxRow, QueueClient } from './client.js';
import { describeError } from './errors.js';
import type { QueueDef } from './policy.js';
import { ALL_QUEUES } from './queues.js';

/**
 * Where outbox rows live. Implemented by `prismaOutboxStore` in `@plexai-mw/db`; defined here so
 * this package does not depend on Prisma.
 */
export interface OutboxStore {
  /**
   * Take up to `limit` unsent rows, oldest first, and lease them for `leaseSeconds` so another relay
   * skips them meanwhile. A relay that dies mid-batch leaves the lease to run out; the rows are then
   * picked up again (and re-adding an existing job id is a no-op).
   */
  claim(limit: number, leaseSeconds: number): Promise<OutboxRow[]>;
  markSent(ids: string[]): Promise<void>;
  /** Keep the row unsent, count the attempt and store the (redacted) error. */
  markFailed(id: string, error: string): Promise<void>;
}

export interface OutboxRelayOptions {
  store: OutboxStore;
  queue: QueueClient;
  logger: Logger;
  /** Pause between empty polls, in ms. Default 1000. A full batch is followed at once by the next. */
  intervalMs?: number;
  batchSize?: number;
  leaseSeconds?: number;
  /** Queues this relay may send to. Default: every queue in `QUEUES`. */
  queues?: readonly QueueDef[];
}

/**
 * Pushes committed outbox rows to Redis. Each row becomes a BullMQ job whose id is the row id, so a
 * row sent twice (crash between enqueue and `markSent`) still produces one job.
 */
export class OutboxRelay {
  private readonly log: Logger;
  private readonly defs: Map<string, QueueDef>;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private stopped = true;

  constructor(private readonly options: OutboxRelayOptions) {
    this.log = options.logger.child({ component: 'outbox-relay' });
    this.defs = new Map((options.queues ?? ALL_QUEUES).map((q) => [q.name, q]));
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule(0);
    this.log.info('outbox relay started');
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.running;
  }

  /** Send everything that is waiting now. Returns how many rows were sent. */
  async flush(): Promise<number> {
    const { store, queue, batchSize = 100, leaseSeconds = 30 } = this.options;
    let total = 0;
    for (;;) {
      const rows = await store.claim(batchSize, leaseSeconds);
      const sent: string[] = [];
      for (const row of rows) {
        try {
          const def = this.defs.get(row.queue);
          if (!def) throw new Error(`Unknown queue "${row.queue}"`);
          await queue.enqueue(def, row.data, { jobId: row.id });
          sent.push(row.id);
        } catch (err) {
          const error = describeError(err);
          this.log.error({ outboxId: row.id, queue: row.queue, err: error }, 'outbox row not sent, will retry');
          await store.markFailed(row.id, error);
        }
      }
      if (sent.length) await store.markSent(sent);
      total += sent.length;
      if (rows.length < batchSize) return total;
    }
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.running = this.flush()
        .then((n) => {
          if (n) this.log.debug({ sent: n }, 'outbox rows sent');
        })
        .catch((err: unknown) => this.log.error({ err: describeError(err) }, 'outbox relay run failed'))
        .finally(() => this.schedule(this.options.intervalMs ?? 1000));
    }, delayMs);
  }
}
