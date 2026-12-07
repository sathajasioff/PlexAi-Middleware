import type { FastifyInstance } from 'fastify';
import type { RouteDeps } from '../server.js';

// GET /health — Railway health check. 503 when the database is unreachable.
export async function healthRoutes(app: FastifyInstance, deps: RouteDeps) {
  app.get('/health', { config: { rateLimit: false } }, async (req, reply) => {
    try {
      await withTimeout(deps.prisma.$queryRaw`SELECT 1`, 2000);
      return reply.send({ status: 'ok', db: 'ok' });
    } catch (err) {
      req.log.error({ err }, 'health check: database unreachable');
      return reply.code(503).send({ status: 'error', db: 'down' });
    }
  });
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}
