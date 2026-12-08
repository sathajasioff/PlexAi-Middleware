import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { MIN_PASSWORD_LENGTH, dummyPasswordHash, hashPassword, signToken, verifyPassword } from '@plexai-mw/security';
import type { RouteDeps } from '../server.js';

const LoginBody = z.object({ email: z.string().trim().toLowerCase().pipe(z.email()), password: z.string().min(1).max(200) });
const PasswordBody = z.object({ currentPassword: z.string().min(1).max(200), newPassword: z.string().min(MIN_PASSWORD_LENGTH).max(200) });

/** POST /api/auth/login: the only unauthenticated /api route. Strictly rate-limited per IP. */
export async function loginRoute(app: FastifyInstance, deps: RouteDeps) {
  app.post(
    '/auth/login',
    { config: { rateLimit: { max: deps.config.LOGIN_RATE_LIMIT_PER_MINUTE, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const body = LoginBody.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: 'bad_request' });
      const admin = await deps.prisma.adminUser.findUnique({ where: { email: body.data.email } });
      // Same work whether or not the account exists: no account enumeration by timing.
      const ok = await verifyPassword(body.data.password, admin?.passwordHash ?? (await dummyPasswordHash()));
      if (!admin || !ok) {
        req.log.warn({ ip: req.ip }, 'admin login failed');
        return reply.code(401).send({ error: 'invalid_credentials' });
      }
      const { token, expiresAt } = signToken({ sub: admin.id, role: admin.role }, deps.config.ADMIN_JWT_SECRET, deps.config.ADMIN_SESSION_HOURS * 3600);
      req.log.info({ adminId: admin.id }, 'admin signed in');
      return { token, expiresAt: expiresAt.toISOString(), admin: { email: admin.email, role: admin.role } };
    },
  );
}

/** Session routes (behind requireAdmin). */
export async function authRoutes(app: FastifyInstance, deps: RouteDeps) {
  app.get('/auth/me', async (req) => ({ admin: { email: req.admin!.email, role: req.admin!.role } }));

  app.post(
    '/auth/password',
    { config: { rateLimit: { max: deps.config.LOGIN_RATE_LIMIT_PER_MINUTE, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const body = PasswordBody.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: 'weak_or_missing_password', minLength: MIN_PASSWORD_LENGTH });
      const admin = await deps.prisma.adminUser.findUniqueOrThrow({ where: { id: req.admin!.id } });
      if (!(await verifyPassword(body.data.currentPassword, admin.passwordHash))) return reply.code(401).send({ error: 'invalid_credentials' });
      await deps.prisma.adminUser.update({ where: { id: admin.id }, data: { passwordHash: await hashPassword(body.data.newPassword) } });
      req.log.info({ adminId: admin.id }, 'admin password changed');
      return { ok: true };
    },
  );
}
