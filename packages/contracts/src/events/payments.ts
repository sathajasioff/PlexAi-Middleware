import { z } from 'zod';
import { CurrencySchema, EmailSchema, NonEmptyString, PlanSchema } from '../common.js';

// Payment events (see docs/EVENTS.md §3.2). The scheduler's Stripe poller reads raw events from
// the Stripe Events API (authenticated with the secret key, so no signature is involved) and
// stores them as-is in `Event.payload`; billing re-fetches the object before acting.
//
// Decision (Phase 0): Stripe is the payment provider. `amount` is in minor units (cents), as
// Stripe reports it. `provider` stays an enum so another adapter can be added later.

/** Stripe event types the Stripe poller asks for (docs/EVENTS.md §3.2). Others are never fetched. */
export const STRIPE_EVENT_TYPES = [
  'checkout.session.completed',
  'invoice.paid',
  'invoice.payment_failed',
  'payment_intent.payment_failed',
  'charge.refunded',
] as const;
export type StripeEventType = (typeof STRIPE_EVENT_TYPES)[number];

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
