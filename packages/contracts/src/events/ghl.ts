import { z } from 'zod';
import { EmailSchema, LanguageSchema, NonEmptyString, PlanSchema } from '../common.js';

// Incoming webhooks from GHL workflows -> gateway `/webhooks/ghl` (see docs/EVENTS.md).
//
// ASSUMPTION: the GHL workflow "Webhook" action is configured to POST a flat JSON body with a
// `type` field and exactly these field names (mapped from {{contact.*}} merge fields).
// GHL workflow webhooks carry no delivery id; how the gateway derives `Event.externalId`
// is decided in Phase 2.

export const GhlFormSubmittedSchema = z.object({
  type: z.literal('form.submitted'),
  contactId: NonEmptyString,
  email: EmailSchema,
  name: NonEmptyString,
  phone: z.string().trim().min(1).nullish(),
  selectedPlan: PlanSchema,
  language: LanguageSchema,
});

export const GhlEventSchema = z.discriminatedUnion('type', [GhlFormSubmittedSchema]);

export type GhlEvent = z.infer<typeof GhlEventSchema>;
export type GhlEventType = GhlEvent['type'];
export const GHL_EVENT_TYPES = GhlEventSchema.options.map((o) => o.shape.type.value);
