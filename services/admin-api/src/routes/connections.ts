import type { FastifyInstance } from 'fastify';
import { ALL_QUEUES, type QueueClient } from '@plexai-mw/queue';
import type { RouteDeps } from '../server.js';

/**
 * Read-only health per integration, from what the middleware already records (decided in Phase 6:
 * API keys stay in the services' env vars, admin-api holds no third-party secrets):
 * - outbound: the BullMQ jobs of that integration's worker (done / failing / retrying in 24 h)
 * - inbound: its poller (last run, last success, last error), from the PollerCursor table
 */
const INTEGRATIONS = [
  { key: 'plexai', queuePrefix: 'plexai', poller: 'plexai' },
  { key: 'ghl', queuePrefix: 'ghl', poller: 'ghl' },
  { key: 'stripe', queuePrefix: 'billing', poller: 'stripe' },
  { key: 'alerts', queuePrefix: 'notification', poller: null },
] as const;

export type HealthStatus = 'ok' | 'degraded' | 'failing' | 'idle';

interface GroupStats {
  completed24h: number;
  failed24h: number;
  retrying: number;
  queued: number;
  lastSuccessAt: Date | null;
  lastFailureAt: Date | null;
  lastError: string | null;
}

const MINUTES_PER_DAY = 1440;
const latest = (a: Date | null, b: Date | null) => (!a ? b : !b ? a : a > b ? a : b);
const sumDay = (data: number[]) => data.slice(0, MINUTES_PER_DAY).reduce((n, v) => n + (Number(v) || 0), 0);

/** Job stats for every queue whose name starts with `<prefix>.`, from Redis. */
async function groupStats(queue: QueueClient, prefix: string): Promise<GroupStats> {
  const stats: GroupStats = { completed24h: 0, failed24h: 0, retrying: 0, queued: 0, lastSuccessAt: null, lastFailureAt: null, lastError: null };
  for (const def of ALL_QUEUES.filter((q) => q.name.startsWith(`${prefix}.`))) {
    const q = queue.queueFor(def);
    // Per-minute counts recorded by the workers (newest first), so "24 h" is the last 1440 points.
    const [done, failed, counts, [lastDone], [lastFailed], retrying] = await Promise.all([
      q.getMetrics('completed', 0, MINUTES_PER_DAY - 1),
      q.getMetrics('failed', 0, MINUTES_PER_DAY - 1),
      q.getJobCounts('waiting', 'active', 'prioritized', 'delayed'),
      q.getJobs(['completed'], 0, 0),
      q.getJobs(['failed'], 0, 0),
      q.getJobs(['delayed'], 0, 49),
    ]);
    stats.completed24h += sumDay(done.data);
    stats.failed24h += sumDay(failed.data);
    // Delayed jobs are retries waiting for their backoff (nothing else is published with a delay).
    stats.retrying += counts.delayed ?? 0;
    stats.queued += (counts.waiting ?? 0) + (counts.active ?? 0) + (counts.prioritized ?? 0);
    if (lastDone?.finishedOn) stats.lastSuccessAt = latest(stats.lastSuccessAt, new Date(lastDone.finishedOn));
    const failures = [
      ...(lastFailed?.finishedOn ? [{ at: new Date(lastFailed.finishedOn), error: lastFailed.failedReason }] : []),
      ...retrying.filter((j) => j.processedOn && j.failedReason).map((j) => ({ at: new Date(j.processedOn!), error: j.failedReason })),
    ];
    for (const f of failures) {
      if (!stats.lastFailureAt || f.at > stats.lastFailureAt) {
        stats.lastFailureAt = f.at;
        stats.lastError = f.error || null;
      }
    }
  }
  return stats;
}

export async function connectionRoutes(app: FastifyInstance, deps: RouteDeps) {
  app.get('/connections', async () => {
    const [groups, pollers] = await Promise.all([
      Promise.all(INTEGRATIONS.map((i) => groupStats(deps.queue, i.queuePrefix))),
      deps.prisma.pollerCursor.findMany(),
    ]);
    const pollerOf = new Map(pollers.map((p) => [p.name, p]));

    return {
      integrations: INTEGRATIONS.map((i, idx) => {
        const g = groups[idx];
        const p = i.poller ? pollerOf.get(i.poller) : undefined;
        // The poller's last run failing counts as a failure of the integration.
        const pollFailing = Boolean(p?.lastError && p.lastRunAt && (!p.lastSuccessAt || p.lastRunAt > p.lastSuccessAt));
        const jobs = healthOf(g, g.lastSuccessAt, g.lastFailureAt);
        return {
          key: i.key,
          status: pollFailing ? 'failing' : jobs === 'idle' && p?.lastSuccessAt ? 'ok' : jobs,
          completed24h: g.completed24h,
          failed24h: g.failed24h,
          retrying: g.retrying,
          queued: g.queued,
          lastSuccessAt: g.lastSuccessAt?.toISOString() ?? null,
          lastFailureAt: g.lastFailureAt?.toISOString() ?? null,
          lastError: g.lastFailureAt ? g.lastError : null,
          poll: i.poller
            ? {
                lastRunAt: p?.lastRunAt?.toISOString() ?? null,
                lastSuccessAt: p?.lastSuccessAt?.toISOString() ?? null,
                lastError: pollFailing ? (p?.lastError ?? null) : null,
                lastFetched: p?.lastFetched ?? 0,
                lastIngested: p?.lastIngested ?? 0,
              }
            : null,
        };
      }),
    };
  });
}

/**
 * failing: jobs are retrying now, or the latest outcome was a failure in the last 24 h
 * degraded: some jobs failed in the last 24 h but the latest outcome was a success
 * ok: work done and nothing failing; idle: no jobs yet
 */
export function healthOf(
  s: { completed24h: number; failed24h: number; retrying: number },
  lastSuccessAt: Date | null,
  lastFailureAt: Date | null,
  now = Date.now(),
): HealthStatus {
  const recentFailure = lastFailureAt !== null && now - lastFailureAt.getTime() < 86_400_000;
  if (s.retrying > 0 || (recentFailure && (!lastSuccessAt || lastFailureAt! > lastSuccessAt))) return 'failing';
  if (s.failed24h > 0 || recentFailure) return 'degraded';
  if (lastSuccessAt || lastFailureAt) return 'ok';
  return 'idle';
}
