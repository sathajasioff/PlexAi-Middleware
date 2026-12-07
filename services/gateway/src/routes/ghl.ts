import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { GhlEventSchema } from '@plexai-mw/contracts';
import { QUEUES } from '@plexai-mw/queue';
import { safeEqual } from '@plexai-mw/security';
import { ingestEvent } from '../ingest.js';
import type { RouteDeps } from '../server.js';
import { header, parseJson, rawBodyOf, rejectPayload, rejectSignature } from '../webhook.js';

// POST /webhooks/ghl — GHL workflow "Webhook" action (docs/EVENTS.md §3.1).
// GHL workflows cannot compute an HMAC, so the action sends a static secret header which is
// compared in constant time.
export async function ghlRoutes(app: FastifyInstance, deps: RouteDeps) {
  app.post('/webhooks/ghl', async (req, reply) => {
    if (!safeEqual(header(req, 'x-webhook-secret'), deps.config.GHL_WEBHOOK_SECRET)) {
      return rejectSignature(req, reply, 'ghl', header(req, 'x-webhook-secret') ? 'mismatch' : 'missing');
    }

    const raw = rawBodyOf(req);
    const json = parseJson(raw);
    if (!json.ok) return rejectPayload(req, reply, 'ghl');
    const event = GhlEventSchema.safeParse(json.value);
    if (!event.success) return rejectPayload(req, reply, 'ghl', event.error);

    // ASSUMPTION: GHL workflow webhooks carry no delivery id. A hash of the exact body makes GHL's
    // own retries (identical bytes) idempotent. An identical re-submission is also treated as a
    // duplicate, which is harmless: downstream jobs upsert by email anyway.
    const externalId = `ghl:${createHash('sha256').update(raw).digest('hex')}`;
    const data = event.data;

    const result = await ingestEvent(deps, {
      source: 'ghl',
      externalId,
      type: data.type,
      payload: json.value as object,
      job: {
        queue: QUEUES.plexaiCreateUser,
        data: (eventId) => ({
          eventId,
          email: data.email,
          name: data.name,
          phone: data.phone,
          language: data.language,
          ghlContactId: data.contactId,
        }),
      },
    });
    req.log.info({ source: 'ghl', type: data.type, ...result }, 'webhook accepted');
    return reply.code(200).send({ received: true, ...result });
  });
}
