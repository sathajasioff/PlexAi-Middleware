import type { FastifyInstance } from 'fastify';
import { findEventJobs } from '../lib/jobs.js';
import type { RouteDeps } from '../server.js';

/**
 * POST /api/events/:id/retry: re-queue the event's failed jobs (one more attempt each, pg-boss
 * `retry`), and set the event back to `pending`. Only what failed runs again; jobs are idempotent
 * (CLAUDE.md rule 4), so this is safe even if a job half-succeeded before failing.
 */
export async function retryRoutes(app: FastifyInstance, deps: RouteDeps) {
  app.post<{ Params: { id: string } }>('/events/:id/retry', async (req, reply) => {
    const event = await deps.prisma.event.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!event) return reply.code(404).send({ error: 'not_found' });

    const failed = (await findEventJobs(deps.queue, event.id)).filter((j) => j.state === 'failed');
    if (failed.length === 0) return reply.code(409).send({ error: 'nothing_to_retry' });

    // Status first: when a job runs it moves pending -> processing (a `failed` event would stay failed).
    await deps.prisma.event.update({ where: { id: event.id }, data: { status: 'pending' } });
    for (const job of failed) {
      await deps.queue.boss.retry(job.queue, job.id);
      // retry() keeps the job's last scheduled start (its backoff); run it now instead.
      await deps.queue.boss.update({ name: job.queue, options: { id: job.id, startAfter: new Date() } });
    }

    req.log.info({ adminId: req.admin!.id, eventId: event.id, jobs: failed.map((j) => `${j.queue}:${j.id}`) }, 'event retried by admin');
    return reply.code(202).send({ retried: failed.map((j) => ({ queue: j.queue, jobId: j.id })) });
  });
}
