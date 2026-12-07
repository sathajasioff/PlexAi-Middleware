import { z } from 'zod';
import { CurrencySchema, EmailSchema, NonEmptyString, PlanSchema } from '../common.js';

// Payment events (see docs/EVENTS.md §3.2). These are the *normalized* shapes the Stripe adapter
// (Phase 4) produces from raw Stripe webhooks; the raw bodies are verified with `Stripe-Signature`
// and stored as-is in `Event.payload`.
//
// Decision (Phase 0): Stripe is the payment provider. `amount` is in minor units (cents), as
// Stripe reports it. `provider` stays an enum so another adapter can be added later.

/**
 * Raw Stripe webhook event types the gateway accepts (docs/EVENTS.md §3.2). Others are
 * acknowledged and ignored. Billing normalizes accepted events into the schemas below (Phase 4).
 */
export const STRIPE_EVENT_TYPES = [
  'checkout.session.completed',
  'invoice.paid',
  'invoice.payment_failed',
  'payment_intent.payment_failed',
  'charge.refunded',
] as const;
export type StripeEventType = (typeof STRIPE_EVENT_TYPES)[number];

/** Minimal shape of a raw Stripe event, enough for the gateway to store and route it. */
export const StripeWebhookEnvelopeSchema = z.looseObject({
  id: z.string().startsWith('evt_'),
  type: NonEmptyString,
  object: z.literal('event'),
});

export const PaymentProviderSchema = z.enum(['stripe']);
export type PaymentProvider = z.infer<typeof PaymentProviderSchema>;

const base = {
  provider: PaymentProviderSchema,
  providerRef: NonEmptyString,
};

export const PaymentSucceededSchema = z.object({
  type: z.literal('payment.succeeded'),
  ...base,
  email: EmailSchema,
  plan: PlanSchema,
  amount: z.number().int().nonnegative(),
  currency: CurrencySchema,
});

export const PaymentFailedSchema = z.object({
  type: z.literal('payment.failed'),
  ...base,
  email: EmailSchema,
  reason: NonEmptyString,
});

export const RefundCreatedSchema = z.object({
  type: z.literal('refund.created'),
  ...base,
  amount: z.number().int().positive(),
});

export const PaymentEventSchema = z.discriminatedUnion('type', [
  PaymentSucceededSchema,
  PaymentFailedSchema,
  RefundCreatedSchema,
]);

export type PaymentEvent = z.infer<typeof PaymentEventSchema>;
export type PaymentEventType = PaymentEvent['type'];
export const PAYMENT_EVENT_TYPES = PaymentEventSchema.options.map((o) => o.shape.type.value);
