import type { FastifyReply, FastifyRequest } from 'fastify';
import { verifyToken } from '@plexai-mw/security';
import type { RouteDeps } from './server.js';

export interface AdminPrincipal {
  id: string;
  email: string;
  role: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    admin?: AdminPrincipal;
  }
}

/**
 * preHandler for every /api route except login: a valid `Authorization: Bearer <token>` for an
 * admin that still exists (deleting the AdminUser row ends its sessions at once).
 */
export function requireAdmin(deps: RouteDeps) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const claims = token ? verifyToken(token, deps.config.ADMIN_JWT_SECRET) : null;
    const admin = claims
      ? await deps.prisma.adminUser.findUnique({ where: { id: claims.sub }, select: { id: true, email: true, role: true } })
      : null;
    if (!admin) return reply.code(401).send({ error: 'unauthorized' });
    req.admin = admin;
  };
}
