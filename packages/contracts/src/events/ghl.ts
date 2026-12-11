import { z } from 'zod';
import { EmailSchema, LanguageSchema, NonEmptyString, PlanSchema } from '../common.js';

// GHL events, derived by the scheduler's GHL poller from form submissions
// (`GET /forms/submissions`, see docs/EVENTS.md §3.1). The poller maps each submission's fields
// into this shape (field keys configurable, see services/scheduler) and stores the submission
// itself as `Event.payload`; `Event.externalId` = `ghl:submission:<submission id>`.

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
