import { STRIPE_EVENT_TYPES } from '@plexai-mw/contracts';
import type { Logger } from '@plexai-mw/logger';
import { QUEUES } from '@plexai-mw/queue';
import { runPoll, type PollResult } from '../cursor.js';
import type { SchedulerDeps } from '../deps.js';
import { existingExternalIds, ingestEvent } from '../ingest.js';

export const stripeExternalId = (eventId: string) => `stripe:${eventId}`;

/**
 * poll-stripe: new Stripe events of the handled types (Events API) -> Events ->
 * `billing.verifyPayment` jobs, oldest first. Cursor: `created` (unix seconds) of the newest event
 * stored. Billing still re-fetches each object from Stripe before acting on it.
 */
export async function pollStripe(deps: SchedulerDeps, log: Logger, signal?: AbortSignal): Promise<PollResult> {
  const now = deps.now ?? (() => new Date());
  const { overlapSeconds, initialLookbackHours } = deps.settings;
  return runPoll(
    deps.prisma,
    'stripe',
    async (cursor) => {
      const since = cursor
        ? Number(cursor) - overlapSeconds
        : Math.floor(now().getTime() / 1000) - initialLookbackHours * 3600;
      const events = await deps.stripe.listEventsSince(STRIPE_EVENT_TYPES, since, { signal });
      const seen = await existingExternalIds(deps.prisma, events.map((e) => stripeExternalId(e.id)));

      let ingested = 0;
      let newest = cursor ? Number(cursor) : null;
      for (const e of events) {
        if (newest === null || e.created > newest) newest = e.created;
        if (seen.has(stripeExternalId(e.id))) continue;
        const r = await ingestEvent(deps, {
          source: 'stripe',
          externalId: stripeExternalId(e.id),
          type: e.type,
          payload: e as object,
          job: { queue: QUEUES.billingVerifyPayment, data: (eventId) => ({ eventId }) },
        });
        if (!r.duplicate) ingested++;
        log.info({ eventId: r.eventId, type: e.type, duplicate: r.duplicate }, 'stripe event ingested');
      }
      return { cursor: newest === null ? null : String(newest), fetched: events.length, ingested };
    },
    now,
  );
}
