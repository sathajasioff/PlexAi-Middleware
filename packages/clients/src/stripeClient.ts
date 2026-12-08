import { HttpClient, type FetchLike } from './http.js';

// Read-only Stripe API client. Billing never trusts a webhook body: it re-fetches the object here
// before acting (docs/EVENTS.md §3.2). Only the fields billing reads are typed.
//
// The API version is pinned, so field locations don't change with the account's default version.
// 2024-06-20 keeps `invoice.subscription`, `invoice.billing_reason` and `line.price` where read below.
export const STRIPE_API_VERSION = '2024-06-20';

type Id<T> = string | (T & { id: string }) | null;

export interface StripePrice {
  id: string;
}

export interface StripeLineItem {
  price: StripePrice | null;
  amount_total?: number;
  period?: { start: number; end: number };
}

export interface StripeCheckoutSession {
  id: string;
  object: 'checkout.session';
  mode: 'payment' | 'subscription' | 'setup';
  status: 'open' | 'complete' | 'expired' | null;
  payment_status: 'paid' | 'unpaid' | 'no_payment_required';
  amount_total: number | null;
  currency: string | null;
  customer_details: { email: string | null } | null;
  metadata: Record<string, string> | null;
  payment_intent: Id<object>;
  subscription: Id<object>;
  invoice: Id<object>;
  line_items?: { data: StripeLineItem[] };
}

export interface StripeInvoice {
  id: string;
  object: 'invoice';
  status: 'draft' | 'open' | 'paid' | 'uncollectible' | 'void' | null;
  billing_reason: string | null;
  customer_email: string | null;
  subscription: Id<object>;
  payment_intent: Id<object>;
  amount_paid: number;
  currency: string;
  lines: { data: StripeLineItem[] };
  last_finalization_error?: { message?: string } | null;
}

export interface StripePaymentIntent {
  id: string;
  object: 'payment_intent';
  status: string;
  receipt_email: string | null;
  metadata: Record<string, string> | null;
  invoice?: Id<object>;
  last_payment_error: { message?: string; code?: string } | null;
}

export interface StripeCharge {
  id: string;
  object: 'charge';
  refunded: boolean;
  amount: number;
  amount_refunded: number;
  payment_intent: Id<object>;
  invoice?: Id<object>;
  billing_details?: { email: string | null } | null;
}

export interface StripeClientOptions {
  secretKey: string;
  baseUrl?: string;
  apiVersion?: string;
  timeoutMs?: number;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

type Opts = { signal?: AbortSignal };

/** The id of an expandable Stripe field. */
export function stripeId(value: Id<object> | undefined): string | null {
  if (!value) return null;
  return typeof value === 'string' ? value : value.id;
}

export class StripeClient {
  private readonly http: HttpClient;

  constructor(options: StripeClientOptions) {
    this.http = new HttpClient({
      service: 'stripe',
      baseUrl: options.baseUrl ?? 'https://api.stripe.com/v1',
      headers: () => ({ Authorization: `Bearer ${options.secretKey}`, 'Stripe-Version': options.apiVersion ?? STRIPE_API_VERSION }),
      timeoutMs: options.timeoutMs,
      fetch: options.fetch,
      sleep: options.sleep,
    });
  }

  /** With `line_items` expanded (the plan comes from their Price id). */
  getCheckoutSession(id: string, opts: Opts = {}) {
    return this.http.request<StripeCheckoutSession>('GET', `/checkout/sessions/${encodeURIComponent(id)}`, {
      query: { 'expand[]': 'line_items' },
      signal: opts.signal,
    });
  }

  getInvoice(id: string, opts: Opts = {}) {
    return this.http.request<StripeInvoice>('GET', `/invoices/${encodeURIComponent(id)}`, { signal: opts.signal });
  }

  getPaymentIntent(id: string, opts: Opts = {}) {
    return this.http.request<StripePaymentIntent>('GET', `/payment_intents/${encodeURIComponent(id)}`, { signal: opts.signal });
  }

  getCharge(id: string, opts: Opts = {}) {
    return this.http.request<StripeCharge>('GET', `/charges/${encodeURIComponent(id)}`, { signal: opts.signal });
  }
}
