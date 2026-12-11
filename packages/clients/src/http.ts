// Shared HTTP plumbing for the API clients: timeouts, abort, JSON, error mapping, 429 handling.
// Uses the global `fetch` (Node 22). Never puts request headers (tokens) into errors or logs.

import type { z } from 'zod';

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface HttpOptions {
  /** Name used in errors, e.g. "ghl" or "plexai". */
  service: string;
  baseUrl: string;
  /** Headers added to every request (auth, API version). May be async (token refresh). */
  headers: () => Record<string, string> | Promise<Record<string, string>>;
  /** Per-attempt timeout. Default 15 s. */
  timeoutMs?: number;
  /** How many times a 429 is retried in-process (honouring Retry-After) before giving up. Default 2. */
  max429Retries?: number;
  /** Longest wait honoured from Retry-After. Longer waits are left to the job retry. Default 30 s. */
  maxRetryAfterMs?: number;
  /** Called before every attempt, e.g. a rate limiter's `take()`. */
  beforeRequest?: () => Promise<void>;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

export interface RequestOptions {
  /** An array value repeats the key (Stripe's `types[]=a&types[]=b`). */
  query?: Record<string, string | string[] | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  /** Aborts the request, e.g. the job's signal when it expires or the worker stops. */
  signal?: AbortSignal;
}

/**
 * A failed API call. `retryable` says whether trying again later can help (429, 5xx, network,
 * timeout); the job then throws and BullMQ retries it with backoff. Message and `code` come from
 * the response, truncated; no request data or secrets are included.
 */
export class ApiError extends Error {
  constructor(
    readonly service: string,
    readonly method: string,
    readonly path: string,
    /** HTTP status, or 0 for network errors and timeouts. */
    readonly status: number,
    message: string,
    readonly retryable: boolean,
    readonly code?: string,
    /** Parsed JSON body of the error response, if any (used for e.g. 409 bodies). */
    body?: unknown,
  ) {
    super(`${service} ${method} ${path} failed (${status || 'network'}): ${message}`);
    this.name = 'ApiError';
    // Not enumerable, so loggers don't print it: response bodies may contain personal data.
    Object.defineProperty(this, 'body', { value: body, enumerable: false });
  }

  declare readonly body?: unknown;
}

const RETRYABLE_STATUS = (s: number) => s === 408 || s === 429 || s >= 500;

export class HttpClient {
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: HttpOptions) {
    this.fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init));
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /**
   * `request`, then check the response against `schema`. A response that doesn't match is an
   * `ApiError` with code `invalid_response` (not retryable: the API contract changed). The message
   * lists the paths that failed, never the values (they may hold personal data).
   */
  async requestParsed<S extends z.ZodType>(method: string, path: string, schema: S, options: RequestOptions = {}): Promise<z.output<S>> {
    const raw = await this.request<unknown>(method, path, options);
    const parsed = schema.safeParse(raw);
    if (parsed.success) return parsed.data;
    const where = [...new Set(parsed.error.issues.map((i) => i.path.join('.') || '(root)'))].slice(0, 5).join(', ');
    throw new ApiError(this.opts.service, method, path, 200, `unexpected response shape at ${where}`, false, 'invalid_response');
  }

  async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const url = new URL(path.replace(/^\//, ''), this.opts.baseUrl.endsWith('/') ? this.opts.baseUrl : `${this.opts.baseUrl}/`);
    for (const [k, v] of Object.entries(options.query ?? {})) {
      if (Array.isArray(v)) for (const item of v) url.searchParams.append(k, item);
      else if (v !== undefined) url.searchParams.set(k, v);
    }

    const max429 = this.opts.max429Retries ?? 2;
    for (let attempt = 0; ; attempt++) {
      await this.opts.beforeRequest?.();
      const res = await this.send(method, path, url, options);
      if (res.ok) {
        if (res.status === 204) return undefined as T;
        const text = await res.text();
        return (text ? JSON.parse(text) : undefined) as T;
      }

      const body = await readBody(res);
      if (res.status === 429 && attempt < max429) {
        const wait = retryAfterMs(res.headers.get('retry-after')) ?? 1000 * 2 ** attempt;
        if (wait <= (this.opts.maxRetryAfterMs ?? 30_000)) {
          await this.sleep(wait);
          continue;
        }
      }
      const { message, code } = errorDetails(body, res.statusText);
      throw new ApiError(this.opts.service, method, path, res.status, message, RETRYABLE_STATUS(res.status), code, body);
    }
  }

  private async send(method: string, path: string, url: URL, options: RequestOptions): Promise<Response> {
    const timeout = AbortSignal.timeout(this.opts.timeoutMs ?? 15_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(await this.opts.headers()),
      ...options.headers,
    };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    try {
      return await this.fetchImpl(url.toString(), {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal,
      });
    } catch (err) {
      const reason = timeout.aborted ? 'timeout' : options.signal?.aborted ? 'aborted' : (err as Error).message;
      throw new ApiError(this.opts.service, method, path, 0, reason, true);
    }
  }
}

async function readBody(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => '');
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text.slice(0, 200);
  }
}

/** Understands `{error:{code,message}}` (PlexAi, EVENTS.md §2.1) and `{message}` (GHL). */
function errorDetails(body: unknown, fallback: string): { message: string; code?: string } {
  const trim = (s: unknown) => (typeof s === 'string' ? s.slice(0, 300) : undefined);
  if (body && typeof body === 'object') {
    const b = body as Record<string, unknown>;
    if (b.error && typeof b.error === 'object') {
      const e = b.error as Record<string, unknown>;
      return { message: trim(e.message) ?? fallback, code: trim(e.code) };
    }
    const msg = Array.isArray(b.message) ? b.message.join('; ') : b.message;
    return { message: trim(msg) ?? trim(b.error) ?? fallback };
  }
  return { message: trim(body) || fallback || 'request failed' };
}

/** Retry-After as seconds or an HTTP date. */
export function retryAfterMs(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}
