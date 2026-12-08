import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import type { PrismaClient } from '@plexai-mw/db';
import type { Logger } from '@plexai-mw/logger';
import type { QueueClient } from '@plexai-mw/queue';
import { requireAdmin } from './auth.js';
import type { AdminApiConfig } from './config.js';
import { authRoutes, loginRoute } from './routes/auth.js';
import { connectionRoutes } from './routes/connections.js';
import { eventRoutes } from './routes/events.js';
import { mappingRoutes } from './routes/mappings.js';
import { retryRoutes } from './routes/retry.js';
import { statsRoutes } from './routes/stats.js';

export interface RouteDeps {
  config: AdminApiConfig;
  prisma: PrismaClient;
  /** Used to read and retry jobs (pg-boss), never to run them. */
  queue: QueueClient;
  now?: () => Date;
}

/**
 * admin-api: private API for the dashboard. Everything under /api needs an admin session except
 * /api/auth/login. Responses never contain secrets; errors never contain internals.
 */
export async function buildServer(deps: RouteDeps & { logger: Logger }): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: deps.logger as unknown as FastifyBaseLogger,
    bodyLimit: 64 * 1024,
    trustProxy: true,
    return503OnClosing: true,
  });

  app.setErrorHandler((err: { statusCode?: number; validation?: unknown }, req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    if (status >= 500) req.log.error({ err }, 'request failed');
    const codes: Record<number, string> = { 400: 'bad_request', 404: 'not_found', 413: 'payload_too_large', 429: 'rate_limited' };
    return reply.code(status).send({ error: codes[status] ?? (status >= 500 ? 'internal_error' : 'bad_request') });
  });

  await app.register(cors, {
    origin: deps.config.allowedOrigins,
    methods: ['GET', 'POST'],
    allowedHeaders: ['Authorization', 'Content-Type'],
    maxAge: 600,
  });
  // Generous global limit; login has its own strict one.
  await app.register(rateLimit, { global: true, max: 600, timeWindow: '1 minute' });

  app.get('/health', { config: { rateLimit: false } }, async (_req, reply) => {
    try {
      await deps.prisma.$queryRaw`SELECT 1`;
      return { status: 'ok', db: 'ok' };
    } catch {
      return reply.code(503).send({ status: 'error', db: 'unreachable' });
    }
  });

  await app.register(
    async (api) => {
      await api.register(loginRoute, deps);
      await api.register(async (secured) => {
        secured.addHook('preHandler', requireAdmin(deps));
        await secured.register(authRoutes, deps);
        await secured.register(eventRoutes, deps);
        await secured.register(retryRoutes, deps);
        await secured.register(statsRoutes, deps);
        await secured.register(connectionRoutes, deps);
        await secured.register(mappingRoutes, deps);
      });
    },
    { prefix: '/api' },
  );
  return app;
}
