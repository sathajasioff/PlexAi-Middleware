import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { Prisma } from '@plexai-mw/db';
import type { RouteDeps } from '../server.js';

const Query = z.object({ days: z.coerce.number().int().min(1).max(90).default(14) });

/** Events stuck in pending/processing longer than this are counted as `stuck`. */
const STUCK_AFTER_MS = 60 * 60 * 1000;

/** GET /api/stats: overview numbers for the dashboard. */
export async function statsRoutes(app: FastifyInstance, deps: RouteDeps) {
  app.get('/stats', async (req, reply) => {
    const query = Query.safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: 'bad_request' });
    const now = deps.now?.() ?? new Date();
    const since = new Date(now.getTime() - query.data.days * 86_400_000);
    const dayAgo = new Date(now.getTime() - 86_400_000);

    const [byStatus, last24h, failed24h, stuck, bySource, daily] = await Promise.all([
      deps.prisma.event.groupBy({ by: ['status'], _count: { _all: true } }),
      deps.prisma.event.count({ where: { createdAt: { gte: dayAgo } } }),
      deps.prisma.event.count({ where: { createdAt: { gte: dayAgo }, status: 'failed' } }),
      deps.prisma.event.count({ where: { status: { in: ['pending', 'processing'] }, updatedAt: { lt: new Date(now.getTime() - STUCK_AFTER_MS) } } }),
      deps.prisma.event.groupBy({ by: ['source'], where: { createdAt: { gte: since } }, _count: { _all: true } }),
      deps.prisma.$queryRaw<Array<{ day: Date; total: bigint; failed: bigint }>>(Prisma.sql`
        SELECT date_trunc('day', "createdAt" AT TIME ZONE 'UTC') AS day,
               count(*) AS total,
               count(*) FILTER (WHERE status = 'failed') AS failed
        FROM "Event" WHERE "createdAt" >= ${since}
        GROUP BY 1 ORDER BY 1`),
    ]);

    return {
      days: query.data.days,
      totals: Object.fromEntries(byStatus.map((s) => [s.status, s._count._all])),
      last24h: { received: last24h, failed: failed24h, failureRate: last24h ? failed24h / last24h : 0 },
      stuck,
      bySource: Object.fromEntries(bySource.map((s) => [s.source, s._count._all])),
      daily: daily.map((d) => ({ day: d.day.toISOString().slice(0, 10), total: Number(d.total), failed: Number(d.failed) })),
    };
  });
}
