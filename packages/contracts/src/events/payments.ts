import { z } from 'zod';
import { CurrencySchema, EmailSchema, NonEmptyString, PlanSchema } from '../common.js';

// Payment events (see docs/EVENTS.md §3.2). These are the *normalized* shapes the Stripe adapter
// (Phase 4) produces from raw Stripe webhooks; the raw bodies are verified with `Stripe-Signature`
// and stored as-is in `Event.payload`.
//
// Decision (Phase 0): Stripe is the payment provider. `amount` is in minor units (cents), as
// Stripe reports it. `provider` stays an enum so another adapter can be added later.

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
