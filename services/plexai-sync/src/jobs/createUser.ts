import { GHL_FIELDS, GHL_STAGES, GHL_TAGS, type JobData } from '@plexai-mw/contracts';
import { findContactByEmail, linkContact, prismaOutbox } from '@plexai-mw/db';
import { QUEUES, type JobContext } from '@plexai-mw/queue';
import type { PlexaiSyncDeps } from '../deps.js';

/**
 * GHL form signup -> PlexAi account (status `pending_payment`) -> GHL follow-up jobs.
 *
 * Idempotent:
 * - already linked in ContactMap -> no API call, nothing re-enqueued (an earlier run did it)
 * - `Idempotency-Key` = event id, so a retry after PlexAi created the user returns the same user
 * - email already in PlexAi (409) -> link the existing user instead of failing
 * The ContactMap link and the follow-up jobs commit in one transaction.
 */
export async function createUser(deps: PlexaiSyncDeps, data: JobData<'plexai.createUser'>, ctx: JobContext) {
  const known = await findContactByEmail(deps.prisma, data.email);
  if (known?.plexaiUserId) {
    if (data.ghlContactId && !known.ghlContactId) {
      await linkContact(deps.prisma, { email: data.email, ghlContactId: data.ghlContactId });
    }
    ctx.log.info({ plexaiUserId: known.plexaiUserId }, 'user already linked, nothing to do');
    return;
  }

  const user = await deps.plexai.createUser(
    { email: data.email, name: data.name, phone: data.phone, language: data.language, ghlContactId: data.ghlContactId },
    { idempotencyKey: data.eventId, signal: ctx.signal },
  );
  // A brand-new account waits for payment. An existing PlexAi account (409) keeps its state: only
  // tag it "pending payment" if PlexAi says so, never downgrade a paying customer.
  const pending = user.created || user.status === 'pending_payment';
  ctx.log.info({ plexaiUserId: user.id, created: user.created, status: user.status }, 'plexai user ready');

  await deps.prisma.$transaction(async (tx) => {
    await linkContact(tx, { email: data.email, plexaiUserId: user.id, ghlContactId: data.ghlContactId });
    const outbox = prismaOutbox(tx);
    const ref = { eventId: data.eventId, email: data.email, ghlContactId: data.ghlContactId };
    await deps.queue.publish(
      QUEUES.ghlUpdateCustomFields,
      {
        ...ref,
        fields: {
          [GHL_FIELDS.plexaiUserId]: user.id,
          ...(user.status ? { [GHL_FIELDS.plexaiStatus]: user.status } : {}),
        },
      },
      { outbox },
    );
    if (pending) {
      await deps.queue.publish(QUEUES.ghlApplyTags, { ...ref, add: [GHL_TAGS.pendingPayment] }, { outbox });
      await deps.queue.publish(QUEUES.ghlUpdatePipeline, { ...ref, stage: GHL_STAGES.pendingPayment }, { outbox });
    }
  });
}
