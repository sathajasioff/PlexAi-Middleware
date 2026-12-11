import {
  GHL_FIELDS,
  GHL_TAGS,
  PlexaiEventSchema,
  type JobData,
  type PlexaiEvent,
} from '@plexai-mw/contracts';
import type { CustomFieldValue } from '@plexai-mw/clients';
import { findContactByPlexaiUserId, linkContact } from '@plexai-mw/db';
import type { JobContext } from '@plexai-mw/queue';
import type { GhlSyncDeps } from '../deps.js';

export interface GhlChanges {
  add: string[];
  remove: string[];
  fields: Record<string, CustomFieldValue>;
}

/** What each PlexAi event changes on the GHL contact. Pure, so it is easy to test and review. */
export function ghlChangesFor(event: PlexaiEvent): GhlChanges {
  const d = event.data;
  switch (event.type) {
    case 'user.registered':
      return { add: [GHL_TAGS.registered], remove: [], fields: { [GHL_FIELDS.plexaiUserId]: event.data.userId } };
    case 'user.first_login':
      return { add: [GHL_TAGS.firstLogin], remove: [], fields: { [GHL_FIELDS.lastLogin]: event.data.at } };
    case 'user.inactive':
      return { add: [GHL_TAGS.inactive(event.data.days)], remove: [], fields: {} };
    case 'plan.renewed':
      return {
        add: [GHL_TAGS.renewed],
        remove: [GHL_TAGS.expired, GHL_TAGS.cancelled],
        fields: {
          [GHL_FIELDS.plan]: event.data.plan,
          [GHL_FIELDS.planEndsAt]: event.data.endsAt,
          [GHL_FIELDS.plexaiStatus]: 'active',
        },
      };
    case 'plan.expired':
      return { add: [GHL_TAGS.expired], remove: [], fields: { [GHL_FIELDS.plexaiStatus]: 'expired' } };
    case 'plan.cancelled':
      return { add: [GHL_TAGS.cancelled], remove: [], fields: { [GHL_FIELDS.plexaiStatus]: 'cancelled' } };
    default: {
      const never: never = event;
      throw new Error(`Unhandled PlexAi event ${(never as { type: string }).type} (${d.userId})`);
    }
  }
}

/**
 * Apply a stored PlexAi event (`Event.id`, from the PlexAi poller) to GHL. `user.registered` upserts the contact and
 * links it; other events need an existing link and are skipped (with a warning) without one.
 */
export async function handlePlexaiEvent(deps: GhlSyncDeps, data: JobData<'ghl.handlePlexaiEvent'>, ctx: JobContext) {
  const stored = await deps.prisma.event.findUnique({ where: { id: data.eventId }, select: { payload: true } });
  if (!stored) throw new Error(`Event ${data.eventId} not found`);
  const event = PlexaiEventSchema.parse(stored.payload);
  const signal = ctx.signal;

  let contactId: string;
  if (event.type === 'user.registered') {
    const { email, name, phone, userId } = event.data;
    contactId = (await deps.ghl.upsertContact({ email, name, phone }, { signal })).id;
    await linkContact(deps.prisma, { email, plexaiUserId: userId, ghlContactId: contactId });
  } else {
    const link = await findContactByPlexaiUserId(deps.prisma, event.data.userId);
    if (!link?.ghlContactId) {
      // ASSUMPTION: no PlexAi `GET /users/:id` in the contract, so an unknown user cannot be found
      // in GHL. Logged and skipped; Phase 5 makes such events visible in alerts/dashboard.
      ctx.log.warn({ type: event.type, plexaiUserId: event.data.userId }, 'no GHL contact linked to this PlexAi user: skipped');
      return;
    }
    contactId = link.ghlContactId;
  }

  const changes = ghlChangesFor(event);
  await deps.ghl.addTags(contactId, changes.add, { signal });
  await deps.ghl.removeTags(contactId, changes.remove, { signal });
  if (Object.keys(changes.fields).length) await deps.ghl.updateCustomFields(contactId, changes.fields, { signal });
  ctx.log.info({ type: event.type, ghlContactId: contactId, add: changes.add }, 'plexai event applied to ghl');
}
