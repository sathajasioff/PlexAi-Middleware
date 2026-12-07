import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance } from 'fastify';

/**
 * Per-client-IP limit across all routes (routes opt out with `config: { rateLimit: false }`).
 * In-memory, so with N gateway replicas the effective limit is N x max. Good enough as a flood
 * guard; move to a shared store if precise global limits are ever needed.
 */
export async function registerRateLimit(app: FastifyInstance, maxPerMinute: number) {
  await app.register(rateLimit, {
    global: true,
    max: maxPerMinute,
    timeWindow: '1 minute',
    onExceeded: (req) => req.log.warn({ ip: req.ip, url: req.url }, 'rate limit exceeded'),
  });
}
