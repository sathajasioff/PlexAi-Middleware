import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Prisma } from '@plexai-mw/db';
import { findEventJobs } from '../lib/jobs.js';
import { searchEventIds, stringsIn } from '../lib/search.js';
import type { RouteDeps } from '../server.js';

export const EVENT_STATUSES = ['pending', 'processing', 'done', 'failed'] as const;

const ListQuery = z.object({
  status: z.enum(EVENT_STATUSES).optional(),
  source: z.string().trim().min(1).max(40).optional(),
  type: z.string().trim().min(1).max(80).optional(),
  q: z.string().trim().min(1).max(320).optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

const encodeCursor = (e: { createdAt: Date; id: string }) => Buffer.from(`${e.createdAt.toISOString()}|${e.id}`).toString('base64url');
function decodeCursor(cursor: string): { createdAt: Date; id: string } | null {
  const [at, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  const createdAt = new Date(at ?? '');
  return id && !Number.isNaN(createdAt.getTime()) ? { createdAt, id } : null;
}

const listFields = { id: true, externalId: true, source: true, type: true, status: true, attempts: true, lastError: true, createdAt: true, updatedAt: true } as const;

export async function eventRoutes(app: FastifyInstance, deps: RouteDeps) {
  /** GET /api/events: newest first, filterable, keyset-paginated (`nextCursor`). */
  app.get('/events', async (req, reply) => {
    const query = ListQuery.safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: 'bad_request' });
    const { status, source, type, q, from, to, cursor, limit } = query.data;

    const where: Prisma.EventWhereInput = { status, source, type };
    if (from || to) where.createdAt = { gte: from ? new Date(from) : undefined, lte: to ? new Date(to) : undefined };
    if (q) where.id = { in: await searchEventIds(deps.prisma, q) };
    if (cursor) {
      const c = decodeCursor(cursor);
      if (!c) return reply.code(400).send({ error: 'bad_request' });
      where.AND = [{ OR: [{ createdAt: { lt: c.createdAt } }, { createdAt: c.createdAt, id: { lt: c.id } }] }];
    }

    const rows = await deps.prisma.event.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit + 1, select: listFields });
    const page = rows.slice(0, limit);
    return { events: page, nextCursor: rows.length > limit ? encodeCursor(page[page.length - 1]!) : null };
  });

  /** GET /api/events/:id: the event, its payload, every job it produced and the contact it is about. */
  app.get<{ Params: { id: string } }>('/events/:id', async (req, reply) => {
    const event = await deps.prisma.event.findUnique({ where: { id: req.params.id } });
    if (!event) return reply.code(404).send({ error: 'not_found' });

    const values = [...stringsIn(event.payload)];
    const [jobs, contact] = await Promise.all([
      findEventJobs(deps.queue, deps.prisma, event.id),
      values.length
        ? deps.prisma.contactMap.findFirst({
            where: { OR: [{ email: { in: values.map((v) => v.toLowerCase()) } }, { plexaiUserId: { in: values } }, { ghlContactId: { in: values } }] },
            select: { email: true, plexaiUserId: true, ghlContactId: true },
          })
        : null,
    ]);
    return { event, jobs, contact, canRetry: jobs.some((j) => j.state === 'failed') };
  });
}
