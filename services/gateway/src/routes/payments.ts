import type { FastifyInstance } from 'fastify';
import { STRIPE_EVENT_TYPES, StripeWebhookEnvelopeSchema } from '@plexai-mw/contracts';
import { QUEUES } from '@plexai-mw/queue';
import { verifyStripeSignature } from '@plexai-mw/security';
import { ingestEvent } from '../ingest.js';
import type { RouteDeps } from '../server.js';
import { header, parseJson, rawBodyOf, rejectPayload, rejectSignature } from '../webhook.js';

const HANDLED = new Set<string>(STRIPE_EVENT_TYPES);

// POST /webhooks/payments — Stripe (docs/EVENTS.md §3.2). The gateway only verifies, stores and
// routes; billing re-fetches the object from Stripe before acting on it (Phase 4).
export async function paymentsRoutes(app: FastifyInstance, deps: RouteDeps) {
  app.post('/webhooks/payments', async (req, reply) => {
    const secret = deps.config.STRIPE_WEBHOOK_SECRET;
    if (!secret) {
      req.log.error('STRIPE_WEBHOOK_SECRET is not set; refusing payment webhooks');
      return reply.code(503).send({ error: 'not_configured' });
    }

    const raw = rawBodyOf(req);
    const sig = verifyStripeSignature(raw, header(req, 'stripe-signature'), secret, { now: deps.now });
    if (!sig.ok) return rejectSignature(req, reply, 'stripe', sig.reason);

    const json = parseJson(raw);
    if (!json.ok) return rejectPayload(req, reply, 'stripe');
    const event = StripeWebhookEnvelopeSchema.safeParse(json.value);
    if (!event.success) return rejectPayload(req, reply, 'stripe', event.error);

    if (!HANDLED.has(event.data.type)) {
      // Acknowledge so Stripe stops retrying; nothing to do for this type.
      req.log.info({ source: 'stripe', type: event.data.type }, 'webhook ignored: unhandled type');
      return reply.code(200).send({ received: true, ignored: true });
    }

    const result = await ingestEvent(deps, {
      source: 'stripe',
      externalId: `stripe:${event.data.id}`,
      type: event.data.type,
      payload: json.value as object,
      job: { queue: QUEUES.billingVerifyPayment, data: (eventId) => ({ eventId }) },
    });
    req.log.info({ source: 'stripe', type: event.data.type, ...result }, 'webhook accepted');
    return reply.code(200).send({ received: true, ...result });
  });
}
