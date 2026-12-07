import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';

/** Webhook routes receive the body as raw bytes (see server.ts) so signatures cover exact bytes. */
export function rawBodyOf(req: FastifyRequest): Buffer {
  return Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
}

export function header(req: FastifyRequest, name: string): string | undefined {
  const v = req.headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
}

export function parseJson(raw: Buffer): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(raw.toString('utf8')) };
  } catch {
    return { ok: false };
  }
}

export function rejectSignature(req: FastifyRequest, reply: FastifyReply, source: string, reason: string) {
  req.log.warn({ source, reason, ip: req.ip }, 'webhook rejected: signature');
  return reply.code(401).send({ error: 'invalid_signature' });
}

export function rejectPayload(req: FastifyRequest, reply: FastifyReply, source: string, error?: z.ZodError) {
  // Field paths and messages only: never echo submitted values back or into logs.
  const issues = error?.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
  req.log.warn({ source, issues }, 'webhook rejected: invalid payload');
  return reply.code(400).send({ error: error ? 'invalid_payload' : 'invalid_json', issues });
}
