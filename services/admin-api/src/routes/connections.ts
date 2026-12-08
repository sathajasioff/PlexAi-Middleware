import type { FastifyInstance } from 'fastify';
import { Prisma } from '@plexai-mw/db';
import { DEFAULT_PGBOSS_SCHEMA } from '@plexai-mw/queue';
import type { RouteDeps } from '../server.js';

/**
 * Read-only health per integration, from what the middleware already records (decided in Phase 6:
 * API keys stay in the workers' env vars, admin-api holds no third-party secrets):
 * - outbound: the pg-boss jobs of that integration's worker (done / failing / retrying in 24 h)
 * - inbound: when its last webhook arrived
 */
const INTEGRATIONS = [
  { key: 'plexai', queuePrefix: 'plexai', webhookSource: 'plexai' },
  { key: 'ghl', queuePrefix: 'ghl', webhookSource: 'ghl' },
  { key: 'stripe', queuePrefix: 'billing', webhookSource: 'stripe' },
  { key: 'alerts', queuePrefix: 'notification', webhookSource: null },
] as const;

export type HealthStatus = 'ok' | 'degraded' | 'failing' | 'idle';

interface Row {
  grp: string;
  completed24h: bigint;
  failed24h: bigint;
  retrying: bigint;
  queued: bigint;
  lastSuccessAt: Date | null;
  lastFailureAt: Date | null;
  lastError: string | null;
}

export async function connectionRoutes(app: FastifyInstance, deps: RouteDeps) {
  app.get('/connections', async () => {
    const schema = Prisma.raw(`"${DEFAULT_PGBOSS_SCHEMA}"`);
    const [rows, webhooks] = await Promise.all([
      deps.prisma.$queryRaw<Row[]>(Prisma.sql`
        WITH j AS (
          SELECT split_part(name, '.', 1) AS grp, state, created_on, completed_on, started_on, output
          FROM ${schema}.job
        ),
        last_failure AS (
          SELECT DISTINCT ON (grp) grp, coalesce(completed_on, started_on, created_on) AS at, output->>'error' AS error
          FROM j WHERE state IN ('failed', 'retry')
          ORDER BY grp, coalesce(completed_on, started_on, created_on) DESC
        )
        SELECT j.grp,
          count(*) FILTER (WHERE state = 'completed' AND completed_on > now() - interval '24 hours') AS "completed24h",
          count(*) FILTER (WHERE state = 'failed' AND completed_on > now() - interval '24 hours') AS "failed24h",
          count(*) FILTER (WHERE state = 'retry') AS retrying,
          count(*) FILTER (WHERE state IN ('created', 'active')) AS queued,
          max(completed_on) FILTER (WHERE state = 'completed') AS "lastSuccessAt",
          max(lf.at) AS "lastFailureAt",
          max(lf.error) AS "lastError"
        FROM j LEFT JOIN last_failure lf ON lf.grp = j.grp
        GROUP BY j.grp`),
      deps.prisma.event.groupBy({ by: ['source'], _max: { createdAt: true } }),
    ]);

    const byGroup = new Map(rows.map((r) => [r.grp, r]));
    const lastWebhook = new Map(webhooks.map((w) => [w.source, w._max.createdAt]));

    return {
      integrations: INTEGRATIONS.map((i) => {
        const r = byGroup.get(i.queuePrefix);
        const stats = {
          completed24h: Number(r?.completed24h ?? 0),
          failed24h: Number(r?.failed24h ?? 0),
          retrying: Number(r?.retrying ?? 0),
          queued: Number(r?.queued ?? 0),
        };
        return {
          key: i.key,
          status: healthOf(stats, r?.lastSuccessAt ?? null, r?.lastFailureAt ?? null),
          ...stats,
          lastSuccessAt: r?.lastSuccessAt?.toISOString() ?? null,
          lastFailureAt: r?.lastFailureAt?.toISOString() ?? null,
          lastError: r?.lastFailureAt ? (r.lastError ?? null) : null,
          lastWebhookAt: i.webhookSource ? (lastWebhook.get(i.webhookSource)?.toISOString() ?? null) : null,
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
