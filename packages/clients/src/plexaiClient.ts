import type { Language, Plan } from '@plexai-mw/contracts';
import { ApiError, HttpClient, type FetchLike } from './http.js';

// PlexAi REST API client. Endpoints, auth and error format follow docs/EVENTS.md §2
// (PROPOSAL v1, not yet confirmed by the PlexAi team).

export type PlexaiUserStatus = 'pending_payment' | 'active' | 'suspended' | 'expired' | 'cancelled';

export interface PlexaiUser {
  id: string;
  email: string;
  status: PlexaiUserStatus;
  plan?: Plan | null;
  startsAt?: string | null;
  endsAt?: string | null;
}

export interface CreatePlexaiUserInput {
  email: string;
  name: string;
  phone?: string | null;
  language: Language;
  ghlContactId?: string;
}

export interface ActivatePlanInput {
  plan: Plan;
  startsAt: string;
  endsAt: string;
  /** Middleware `Subscription.id`; PlexAi must not extend twice for the same id. */
  subscriptionId: string;
  paymentRef?: string;
}

export interface CreatedUser {
  id: string;
  /** Known when PlexAi returned the user; absent for a bare `409` with an id. */
  status?: PlexaiUserStatus;
  /** false when the email already existed in PlexAi. */
  created: boolean;
}

export type StatusAction = 'suspend' | 'expire' | 'reactivate';

export interface PlexaiClientOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

interface CallOptions {
  signal?: AbortSignal;
  /** Sent as `Idempotency-Key`. Use a value stable across job retries (e.g. the event id). */
  idempotencyKey?: string;
}

export class PlexaiClient {
  private readonly http: HttpClient;

  constructor(options: PlexaiClientOptions) {
    this.http = new HttpClient({
      service: 'plexai',
      baseUrl: options.baseUrl,
      headers: () => ({ Authorization: `Bearer ${options.apiKey}` }),
      timeoutMs: options.timeoutMs,
      fetch: options.fetch,
      sleep: options.sleep,
    });
  }

  /**
   * `POST /users`. Returns the new user, or the existing one when the email is taken
   * (`409 user_exists`), so callers can treat both the same way. `created` tells them apart.
   */
  async createUser(input: CreatePlexaiUserInput, opts: CallOptions = {}): Promise<CreatedUser> {
    try {
      const user = await this.http.request<PlexaiUser>('POST', '/users', {
        body: dropNullish(input),
        signal: opts.signal,
        headers: idempotency(opts),
      });
      return { id: user.id, status: user.status, created: true };
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 409) throw err;
      // ASSUMPTION: the 409 body carries the existing id (EVENTS.md §2.2, open question 3).
      // Without it, fall back to the proposed lookup by email.
      const id = (err.body as { id?: unknown } | undefined)?.id;
      if (typeof id === 'string' && id) {
        return { id, created: false };
      }
      const existing = await this.findUserByEmail(input.email, opts);
      if (!existing) throw err;
      return { id: existing.id, status: existing.status, created: false };
    }
  }

  /** `GET /users?email=` (proposed, EVENTS.md open question 2). `null` when not found. */
  async findUserByEmail(email: string, opts: CallOptions = {}): Promise<PlexaiUser | null> {
    try {
      return await this.http.request<PlexaiUser>('GET', '/users', { query: { email }, signal: opts.signal });
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return null;
      throw err;
    }
  }

  /** `POST /users/:id/plan`. Only after a verified payment (CLAUDE.md rule 5). */
  async activatePlan(userId: string, input: ActivatePlanInput, opts: CallOptions = {}): Promise<PlexaiUser> {
    return this.http.request<PlexaiUser>('POST', `/users/${encodeURIComponent(userId)}/plan`, {
      body: dropNullish(input),
      signal: opts.signal,
      headers: idempotency(opts),
    });
  }

  /** `PATCH /users/:id/status`. */
  async updateStatus(userId: string, action: StatusAction, reason?: string, opts: CallOptions = {}): Promise<PlexaiUser> {
    return this.http.request<PlexaiUser>('PATCH', `/users/${encodeURIComponent(userId)}/status`, {
      body: dropNullish({ action, reason }),
      signal: opts.signal,
    });
  }
}

function idempotency(opts: CallOptions): Record<string, string> | undefined {
  return opts.idempotencyKey ? { 'Idempotency-Key': opts.idempotencyKey } : undefined;
}

function dropNullish<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null)) as Partial<T>;
}
