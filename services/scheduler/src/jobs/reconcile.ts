import { prismaOutboxStore } from '@plexai-mw/db';
import type { Logger } from '@plexai-mw/logger';
import { QUEUES, describeError, type QueueDef } from '@plexai-mw/queue';
import { POLLERS, runPoll, type PollResult } from '../cursor.js';
import type { SchedulerDeps } from '../deps.js';
import { ingestEvent } from '../ingest.js';
import { stripeExternalId } from '../pollers/stripe.js';

const QUEUE_BY_NAME = new Map<string, QueueDef>(Object.values(QUEUES).map((q) => [q.name, q]));
const ORPHAN_AFTER_MINUTES = 15;
const CHECKOUT_LOOKBACK_HOURS = 48;
const OUTBOX_KEEP_DAYS = 7;

export interface ReconcileReport {
  stuckOutbox: number;
  resent: number;
  stalePollers: string[];
  missedCheckouts: number;
  pruned: number;
}

/**
 * reconcile (hourly): safety net for the pieces that should never go wrong.
 * 1. Outbox rows unsent for too long -> critical alert (Redis down, or a relay not running).
 * 2. Events still `pending` after 15 min whose job is missing from Redis (e.g. Redis lost its last
 *    second of writes) -> the job is sent again from its outbox row, same job id.
 * 3. Pollers with no successful run for 3 intervals + 5 min -> warning.
 * 4. Paid Stripe Checkout Sessions of the last 48 h that no Event or Subscription knows about
 *    (the poller missed them, e.g. after a long outage) -> ingested as a synthetic
 *    `checkout.session.completed`, which billing verifies with Stripe like any other.
 * 5. Sent outbox rows older than 7 days are deleted.
 */
export async function reconcile(deps: SchedulerDeps, log: Logger, signal?: AbortSignal): Promise<ReconcileReport> {
  const now = deps.now ?? (() => new Date());
  const report: ReconcileReport = { stuckOutbox: 0, resent: 0, stalePollers: [], missedCheckouts: 0, pruned: 0 };
  await runPoll(
    deps.prisma,
    'reconcile',
    async (): Promise<PollResult> => {
      const at = now();
      const outbox = prismaOutboxStore(deps.prisma);

      // 1. stuck outbox
      const stuck = await outbox.stuck(deps.settings.outboxStuckSeconds);
      report.stuckOutbox = stuck.count;
      if (stuck.count) {
        await alert(deps, 'critical', 'Outbox rows are not being sent', `${stuck.count} job(s) written to the outbox have not reached Redis (oldest ${stuck.oldest?.toISOString()}). Last error: ${stuck.lastError ?? 'none'}. Check Redis and that the services are running.`);
      }

      // 2. pending events whose job vanished from Redis
      const pending = await deps.prisma.event.findMany({
        where: { status: 'pending', createdAt: { lt: new Date(at.getTime() - ORPHAN_AFTER_MINUTES * 60_000) } },
        select: { id: true },
        orderBy: { createdAt: 'asc' },
        take: 200,
      });
      for (const { id } of pending) {
        const rows = await deps.prisma.outbox.findMany({ where: { data: { path: ['eventId'], equals: id }, sentAt: { not: null } } });
        for (const row of rows) {
          const def = QUEUE_BY_NAME.get(row.queue);
          if (!def || (await deps.queue.queueFor(def).getJob(row.id))) continue;
          await deps.queue.enqueue(def, row.data, { jobId: row.id });
          report.resent++;
          log.warn({ eventId: id, queue: row.queue, jobId: row.id }, 'job missing from Redis, sent again');
        }
      }
      if (report.resent) await alert(deps, 'warning', 'Jobs re-sent by reconcile', `${report.resent} job(s) of pending events were missing from Redis and were sent again from the outbox.`);

      // 3. stale pollers
      const cursors = await deps.prisma.pollerCursor.findMany({ where: { name: { in: [...POLLERS] } } });
      for (const name of POLLERS) {
        const c = cursors.find((r) => r.name === name);
        const limitMs = (3 * deps.settings.intervals[name] + 300) * 1000;
        if (!c?.lastSuccessAt || at.getTime() - c.lastSuccessAt.getTime() > limitMs) report.stalePollers.push(name);
      }
      if (report.stalePollers.length) {
        const detail = report.stalePollers
          .map((n) => {
            const c = cursors.find((r) => r.name === n);
            return `${n}: last success ${c?.lastSuccessAt?.toISOString() ?? 'never'}${c?.lastError ? `, last error: ${c.lastError}` : ''}`;
          })
          .join('\n');
        await alert(deps, 'warning', `Poller(s) not succeeding: ${report.stalePollers.join(', ')}`, detail);
      }

      // 4. paid checkouts nobody knows about
      try {
        const since = Math.floor(at.getTime() / 1000) - CHECKOUT_LOOKBACK_HOURS * 3600;
        const sessions = (await deps.stripe.listCompletedCheckoutSessionsSince(since, { signal })).filter((s) => s.payment_status === 'paid');
        for (const s of sessions) {
          const known =
            (await deps.prisma.subscription.findFirst({ where: { provider: 'stripe', providerRef: s.id }, select: { id: true } })) ??
            (await deps.prisma.event.findFirst({ where: { source: 'stripe', payload: { path: ['data', 'object', 'id'], equals: s.id } }, select: { id: true } }));
          if (known) continue;
          const evt = `evt_reconcile_${s.id}`;
          await ingestEvent(deps, {
            source: 'stripe',
            externalId: stripeExternalId(evt),
            type: 'checkout.session.completed',
            payload: { id: evt, object: 'event', type: 'checkout.session.completed', created: s.created, data: { object: { id: s.id } }, synthetic: true },
            job: { queue: QUEUES.billingVerifyPayment, data: (eventId) => ({ eventId }) },
          });
          report.missedCheckouts++;
        }
        if (report.missedCheckouts) await alert(deps, 'warning', 'Missed payments recovered', `${report.missedCheckouts} paid checkout(s) were not seen by the Stripe poller and have been queued for verification.`);
      } catch (err) {
        log.error({ err: describeError(err) }, 'reconcile: checkout check failed');
      }

      // 5. prune
      report.pruned = await outbox.prune(OUTBOX_KEEP_DAYS);

      log.info(report, 'reconcile done');
      return { cursor: null, fetched: pending.length, ingested: report.resent + report.missedCheckouts };
    },
    now,
  );
  return report;
}

async function alert(deps: SchedulerDeps, severity: 'warning' | 'critical', title: string, message: string) {
  // At most one per title per hour (reconcile itself runs hourly).
  await deps.queue.publish(QUEUES.notificationSendAlert, { severity, title, message }, { dedupe: { key: `reconcile.${title}`, ttlSeconds: 3000 } });
}
