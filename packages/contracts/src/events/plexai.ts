import { z } from 'zod';
import { IsoDateTimeSchema, EmailSchema, LanguageSchema, NonEmptyString, PlanSchema } from '../common.js';

// Incoming webhooks from PlexAi -> gateway `/webhooks/plexai` (see docs/EVENTS.md).
//
// ASSUMPTION: PlexAi sends every webhook in one envelope `{ id, type, occurredAt, data }`.
// `id` is unique per delivery attempt group and is stored as `Event.externalId` for idempotency.
// To be confirmed with the PlexAi developers (Phase 0).

function plexaiEvent<T extends string, D extends z.ZodObject>(type: T, data: D) {
  return z.object({
    id: NonEmptyString,
    type: z.literal(type),
    occurredAt: IsoDateTimeSchema,
    data,
  });
}

export const PlexaiUserRegisteredSchema = plexaiEvent(
  'user.registered',
  z.object({
    userId: NonEmptyString,
    email: EmailSchema,
    name: NonEmptyString,
    phone: z.string().trim().min(1).nullish(),
    language: LanguageSchema,
  }),
);

export const PlexaiUserFirstLoginSchema = plexaiEvent(
  'user.first_login',
  z.object({ userId: NonEmptyString, at: IsoDateTimeSchema }),
);

export const PlexaiUserInactiveSchema = plexaiEvent(
  'user.inactive',
  z.object({ userId: NonEmptyString, days: z.number().int().positive() }),
);

export const PlexaiPlanRenewedSchema = plexaiEvent(
  'plan.renewed',
  z.object({ userId: NonEmptyString, plan: PlanSchema, endsAt: IsoDateTimeSchema }),
);

export const PlexaiPlanExpiredSchema = plexaiEvent(
  'plan.expired',
  z.object({ userId: NonEmptyString, plan: PlanSchema }),
);

export const PlexaiPlanCancelledSchema = plexaiEvent(
  'plan.cancelled',
  z.object({ userId: NonEmptyString, reason: NonEmptyString }),
);

export const PlexaiEventSchema = z.discriminatedUnion('type', [
  PlexaiUserRegisteredSchema,
  PlexaiUserFirstLoginSchema,
  PlexaiUserInactiveSchema,
  PlexaiPlanRenewedSchema,
  PlexaiPlanExpiredSchema,
  PlexaiPlanCancelledSchema,
]);

export type PlexaiEvent = z.infer<typeof PlexaiEventSchema>;
export type PlexaiEventType = PlexaiEvent['type'];
export const PLEXAI_EVENT_TYPES = PlexaiEventSchema.options.map((o) => o.shape.type.value);
