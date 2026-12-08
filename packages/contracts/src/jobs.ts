import { z } from 'zod';
import { EmailSchema, IsoDateTimeSchema, LanguageSchema, NonEmptyString, PlanSchema } from './common.js';

// Payload schemas for every pg-boss job. Queue names and retry policies live in
// `packages/queue/src/queues.ts`; this file only describes the data.
//
// Jobs triggered by an incoming webhook carry `eventId` (= `Event.id`) so logs correlate and the
// worker can load the stored event. Field lists are provisional and will be refined when each
// worker is implemented (Phase 3 / 4 / 5).

export const EventIdSchema = z.uuid();

const eventRef = { eventId: EventIdSchema };

/** Identify a GHL contact by id when known, otherwise by email. */
const contactRef = {
  ghlContactId: NonEmptyString.optional(),
  email: EmailSchema,
};

export const JobSchemas = {
  // --- ghl-sync -------------------------------------------------------------
  'ghl.upsertContact': z.object({
    ...eventRef,
    ...contactRef,
    name: NonEmptyString.optional(),
    phone: z.string().trim().min(1).nullish(),
    language: LanguageSchema.optional(),
  }),
  'ghl.applyTags': z.object({
    ...eventRef,
    ...contactRef,
    add: z.array(NonEmptyString).default([]),
    remove: z.array(NonEmptyString).default([]),
  }),
  'ghl.updatePipeline': z.object({
    ...eventRef,
    ...contactRef,
    stage: NonEmptyString,
  }),
  /** Apply a PlexAi webhook event to GHL (tags / pipeline / fields via `FieldMapping`). */
  'ghl.handlePlexaiEvent': z.object({ ...eventRef }),
  'ghl.updateCustomFields': z.object({
    ...eventRef,
    ...contactRef,
    fields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
  }),

  // --- plexai-sync ----------------------------------------------------------
  'plexai.createUser': z.object({
    ...eventRef,
    email: EmailSchema,
    name: NonEmptyString,
    phone: z.string().trim().min(1).nullish(),
    language: LanguageSchema,
    ghlContactId: NonEmptyString.optional(),
  }),
  'plexai.updateStatus': z.object({
    ...eventRef,
    plexaiUserId: NonEmptyString,
    action: z.enum(['suspend', 'expire', 'reactivate']),
  }),
  'plexai.activatePlan': z.object({
    ...eventRef,
    subscriptionId: z.uuid(),
    plexaiUserId: NonEmptyString,
    plan: PlanSchema,
    startsAt: IsoDateTimeSchema,
    endsAt: IsoDateTimeSchema,
    /** Provider payment id (Stripe PaymentIntent / Invoice), passed to PlexAi for its records. */
    paymentRef: NonEmptyString.optional(),
  }),

  // --- billing --------------------------------------------------------------
  'billing.verifyPayment': z.object({ ...eventRef }),
  'billing.handleRenewal': z.object({ ...eventRef }),
  'billing.handleExpiry': z.object({ subscriptionId: z.uuid() }),
  /** Cron (pg-boss schedule): find active periods past `endsAt` and enqueue `billing.handleExpiry`. */
  'billing.expirySweep': z.object({}),

  // --- notification ---------------------------------------------------------
  'notification.sendAlert': z.object({
    severity: z.enum(['info', 'warning', 'critical']),
    title: NonEmptyString,
    message: NonEmptyString,
    eventId: EventIdSchema.optional(),
  }),
} as const;

export type JobName = keyof typeof JobSchemas;
export type JobData<N extends JobName> = z.output<(typeof JobSchemas)[N]>;
export type JobInput<N extends JobName> = z.input<(typeof JobSchemas)[N]>;
