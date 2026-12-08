import { stripeId, type StripeClient, type StripeLineItem } from '@plexai-mw/clients';
import { EmailSchema, type Plan } from '@plexai-mw/contracts';

// Stripe adapter: turns re-fetched Stripe objects into what billing needs. Every decision is made
// on data fetched from the Stripe API with our secret key, never on the webhook body, and the plan
// comes from the paid Price id, never from form data (CLAUDE.md rule 5).

export type StripeApi = Pick<StripeClient, 'getCheckoutSession' | 'getInvoice' | 'getPaymentIntent' | 'getCharge'>;
/** Stripe Price id -> plan. */
export type PriceMap = Readonly<Record<string, Plan>>;

export interface VerifiedPayment {
  provider: 'stripe';
  /** What paid the period (Checkout Session or Invoice id): unique per period. */
  providerRef: string;
  paymentRef: string | null;
  providerSubscriptionId: string | null;
  email: string;
  plan: Plan;
  amount: number;
  currency: string | null;
  ghlContactId?: string;
}

export type Verification = { paid: true; payment: VerifiedPayment } | { paid: false; reason: string };

/** A paid object we cannot map to a plan or a person: needs a human, not a retry. */
export class PaymentMappingError extends Error {
  /** Not retried: the job stops and alerts at once. */
  readonly retryable = false;
  constructor(message: string) {
    super(message);
    this.name = 'PaymentMappingError';
  }
}

export class StripeProvider {
  constructor(
    private readonly api: StripeApi,
    private readonly prices: PriceMap,
  ) {}

  async verifyCheckoutSession(id: string, signal?: AbortSignal): Promise<Verification> {
    const s = await this.api.getCheckoutSession(id, { signal });
    if (s.status !== 'complete' || s.payment_status !== 'paid') {
      return { paid: false, reason: `checkout session status=${s.status} payment_status=${s.payment_status}` };
    }
    return {
      paid: true,
      payment: {
        provider: 'stripe',
        providerRef: s.id,
        paymentRef: stripeId(s.payment_intent) ?? stripeId(s.invoice),
        providerSubscriptionId: stripeId(s.subscription),
        email: this.email(s.metadata?.email ?? s.customer_details?.email, `checkout session ${s.id}`),
        plan: this.plan(s.line_items?.data ?? [], `checkout session ${s.id}`),
        amount: s.amount_total ?? 0,
        currency: s.currency?.toUpperCase() ?? null,
        ghlContactId: s.metadata?.ghlContactId || undefined,
      },
    };
  }

  /** A paid invoice, plus why it was issued (`subscription_cycle` = renewal). */
  async verifyInvoice(id: string, signal?: AbortSignal): Promise<Verification & { billingReason: string | null }> {
    const inv = await this.api.getInvoice(id, { signal });
    if (inv.status !== 'paid') return { paid: false, reason: `invoice status=${inv.status}`, billingReason: inv.billing_reason };
    return {
      paid: true,
      billingReason: inv.billing_reason,
      payment: {
        provider: 'stripe',
        providerRef: inv.id,
        paymentRef: stripeId(inv.payment_intent) ?? inv.id,
        providerSubscriptionId: stripeId(inv.subscription),
        email: this.email(inv.customer_email, `invoice ${inv.id}`),
        plan: this.plan(inv.lines.data, `invoice ${inv.id}`),
        amount: inv.amount_paid,
        currency: inv.currency.toUpperCase(),
      },
    };
  }

  /** Re-check a failed payment. `failed: false` if it has since succeeded. */
  async failedPayment(
    kind: 'invoice' | 'payment_intent',
    id: string,
    signal?: AbortSignal,
  ): Promise<{ failed: boolean; email: string | null; reason: string }> {
    if (kind === 'invoice') {
      const inv = await this.api.getInvoice(id, { signal });
      return {
        failed: inv.status !== 'paid',
        email: safeEmail(inv.customer_email),
        reason: inv.last_finalization_error?.message ?? `invoice status=${inv.status}`,
      };
    }
    const pi = await this.api.getPaymentIntent(id, { signal });
    return {
      failed: pi.status !== 'succeeded',
      email: safeEmail(pi.metadata?.email ?? pi.receipt_email),
      reason: pi.last_payment_error?.message ?? pi.last_payment_error?.code ?? `payment_intent status=${pi.status}`,
    };
  }

  /** Payment ids a (full) refund relates to, to find the period it paid for. */
  async refund(chargeId: string, signal?: AbortSignal): Promise<{ fullyRefunded: boolean; paymentRefs: string[] }> {
    const ch = await this.api.getCharge(chargeId, { signal });
    const refs = [stripeId(ch.payment_intent), stripeId(ch.invoice)].filter((r): r is string => Boolean(r));
    return { fullyRefunded: ch.refunded, paymentRefs: refs };
  }

  private plan(lines: StripeLineItem[], what: string): Plan {
    const plans = new Set(lines.map((l) => (l.price ? this.prices[l.price.id] : undefined)).filter((p): p is Plan => Boolean(p)));
    if (plans.size !== 1) {
      throw new PaymentMappingError(
        `${what}: expected exactly one PlexAi plan price, found ${plans.size} (prices: ${lines.map((l) => l.price?.id ?? '?').join(', ') || 'none'})`,
      );
    }
    return [...plans][0];
  }

  private email(value: string | null | undefined, what: string): string {
    const email = safeEmail(value);
    if (!email) throw new PaymentMappingError(`${what}: no customer email`);
    return email;
  }
}

function safeEmail(value: string | null | undefined): string | null {
  const parsed = EmailSchema.safeParse(value ?? '');
  return parsed.success ? parsed.data : null;
}
