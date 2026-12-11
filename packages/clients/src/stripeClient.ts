import { z } from 'zod';
import { HttpClient, type FetchLike } from './http.js';

// Read-only Stripe API client. The scheduler polls the Events API; billing never trusts an event
// body: it re-fetches the object here before acting (docs/EVENTS.md §3.2). Only the fields billing
// reads are typed.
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

/** An entry of `GET /v1/events`. Kept whole (loose) because it is stored as the Event payload. */
export const StripeEventSchema = z.looseObject({
  id: z.string().min(1),
  type: z.string().min(1),
  created: z.number().int(),
  data: z.looseObject({ object: z.looseObject({ id: z.string().min(1) }) }),
});
export type StripeEvent = z.output<typeof StripeEventSchema>;

const StripeListSchema = <T extends z.ZodType>(item: T) => z.object({ data: z.array(item), has_more: z.boolean() });

/** What the reconcile job reads from `GET /v1/checkout/sessions`. */
export const StripeCheckoutSessionSummarySchema = z.looseObject({
  id: z.string().min(1),
  created: z.number().int(),
  status: z.string().nullable(),
  payment_status: z.string(),
});
export type StripeCheckoutSessionSummary = z.output<typeof StripeCheckoutSessionSummarySchema>;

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

  /**
   * `GET /v1/events?types[]=...&created[gte]=`: every matching event created at or after `since`
   * (unix seconds), following `has_more`. Stripe lists newest first; this returns them oldest
   * first, the order they must be applied in. Stripe keeps events for 30 days.
   */
  async listEventsSince(types: readonly string[], since: number, opts: Opts & { pageSize?: number; maxPages?: number } = {}): Promise<StripeEvent[]> {
    return (await this.listAll('/events', StripeEventSchema, { 'types[]': [...types], 'created[gte]': String(since) }, opts)).reverse();
  }

  /** `GET /v1/checkout/sessions?status=complete&created[gte]=`, newest first (reconcile job). */
  async listCompletedCheckoutSessionsSince(since: number, opts: Opts & { pageSize?: number; maxPages?: number } = {}): Promise<StripeCheckoutSessionSummary[]> {
    return this.listAll('/checkout/sessions', StripeCheckoutSessionSummarySchema, { status: 'complete', 'created[gte]': String(since) }, opts);
  }

  private async listAll<T extends z.ZodType<{ id: string }>>(
    path: string,
    item: T,
    query: Record<string, string | string[]>,
    opts: Opts & { pageSize?: number; maxPages?: number },
  ): Promise<z.output<T>[]> {
    const out: z.output<T>[] = [];
    let startingAfter: string | undefined;
    for (let page = 0; page < (opts.maxPages ?? 50); page++) {
      const res = await this.http.requestParsed('GET', path, StripeListSchema(item), {
        query: { ...query, limit: String(opts.pageSize ?? 100), starting_after: startingAfter },
        signal: opts.signal,
      });
      out.push(...(res.data as z.output<T>[]));
      if (!res.has_more || !res.data.length) return out;
      startingAfter = (res.data[res.data.length - 1] as { id: string }).id;
    }
    // Stripe lists newest first, so stopping early would drop the OLDEST items while a cursor moves
    // past them. Fail the run instead (retried; an alert follows if it keeps happening).
    throw new Error(`stripe GET ${path}: more than ${opts.maxPages ?? 50} pages, refusing a partial list`);
  }
}
