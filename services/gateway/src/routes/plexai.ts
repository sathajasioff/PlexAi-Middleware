import type { FastifyInstance } from 'fastify';
import { PlexaiEventSchema } from '@plexai-mw/contracts';
import { QUEUES } from '@plexai-mw/queue';
import { verifyTimestampedHmac } from '@plexai-mw/security';
import { ingestEvent } from '../ingest.js';
import type { RouteDeps } from '../server.js';
import { header, parseJson, rawBodyOf, rejectPayload, rejectSignature } from '../webhook.js';

// POST /webhooks/plexai — signed per docs/EVENTS.md §1.2. Every PlexAi event goes to ghl-sync,
// which applies the configured tags / pipeline / fields (Phase 3).
export async function plexaiRoutes(app: FastifyInstance, deps: RouteDeps) {
  app.post('/webhooks/plexai', async (req, reply) => {
    const raw = rawBodyOf(req);
    const sig = verifyTimestampedHmac(
      raw,
      header(req, 'x-plexai-timestamp'),
      header(req, 'x-plexai-signature'),
      deps.config.PLEXAI_WEBHOOK_SECRET,
      { now: deps.now },
    );
    if (!sig.ok) return rejectSignature(req, reply, 'plexai', sig.reason);

    const json = parseJson(raw);
    if (!json.ok) return rejectPayload(req, reply, 'plexai');
    const event = PlexaiEventSchema.safeParse(json.value);
    if (!event.success) return rejectPayload(req, reply, 'plexai', event.error);

    const result = await ingestEvent(deps, {
      source: 'plexai',
      externalId: `plexai:${event.data.id}`,
      type: event.data.type,
      payload: json.value as object,
      job: { queue: QUEUES.ghlHandlePlexaiEvent, data: (eventId) => ({ eventId }) },
    });
    req.log.info({ source: 'plexai', type: event.data.type, ...result }, 'webhook accepted');
    return reply.code(200).send({ received: true, ...result });
  });
}
