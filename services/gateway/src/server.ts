import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import type { PrismaClient } from '@plexai-mw/db';
import type { Logger } from '@plexai-mw/logger';
import type { QueueClient } from '@plexai-mw/queue';
import type { GatewayConfig } from './config.js';
import { registerRateLimit } from './middleware/rateLimit.js';
import { ghlRoutes } from './routes/ghl.js';
import { healthRoutes } from './routes/health.js';
import { paymentsRoutes } from './routes/payments.js';
import { plexaiRoutes } from './routes/plexai.js';

export interface RouteDeps {
  config: GatewayConfig;
  prisma: PrismaClient;
  queue: QueueClient;
  /** Current time in ms; injected by tests for signature timestamp checks. */
  now?: () => number;
}

export const BODY_LIMIT_BYTES = 1024 * 1024;

export async function buildServer(deps: RouteDeps & { logger: Logger }): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: deps.logger as unknown as FastifyBaseLogger,
    bodyLimit: BODY_LIMIT_BYTES,
    trustProxy: true, // behind Railway's proxy: use X-Forwarded-For for req.ip
    return503OnClosing: true,
  });

  // Keep JSON bodies as raw bytes: signatures must be checked against the exact bytes received.
  // Routes parse JSON themselves after verification.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  // Never leak internals in error responses.
  app.setErrorHandler((err: { statusCode?: number }, req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    if (status >= 500) req.log.error({ err }, 'request failed');
    const codes: Record<number, string> = { 413: 'payload_too_large', 429: 'rate_limited', 500: 'internal_error' };
    return reply.code(status).send({ error: codes[status] ?? 'bad_request' });
  });

  await registerRateLimit(app, deps.config.RATE_LIMIT_PER_MINUTE);
  await app.register(healthRoutes, deps);
  await app.register(plexaiRoutes, deps);
  await app.register(ghlRoutes, deps);
  await app.register(paymentsRoutes, deps);
  return app;
}
