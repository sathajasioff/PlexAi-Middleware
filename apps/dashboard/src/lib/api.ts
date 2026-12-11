// admin-api client. The session token lives in sessionStorage: it is gone when the tab closes, and
// it is sent only to admin-api as a Bearer header.

const BASE = (import.meta.env.VITE_ADMIN_API_URL as string | undefined)?.replace(/\/$/, '') ?? '';
const TOKEN_KEY = 'plexai-mw.session';

export interface Session {
  token: string;
  expiresAt: string;
  admin: { email: string; role: string };
}

export const session = {
  get(): Session | null {
    try {
      const s = JSON.parse(sessionStorage.getItem(TOKEN_KEY) ?? 'null') as Session | null;
      return s && new Date(s.expiresAt).getTime() > Date.now() ? s : null;
    } catch {
      return null;
    }
  },
  set(s: Session) {
    sessionStorage.setItem(TOKEN_KEY, JSON.stringify(s));
  },
  clear() {
    sessionStorage.removeItem(TOKEN_KEY);
  },
};

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

/** Called on any 401: the session is over (expired, revoked or password changed elsewhere). */
let onUnauthorized: () => void = () => undefined;
export const setUnauthorizedHandler = (fn: () => void) => {
  onUnauthorized = fn;
};

export async function api<T>(path: string, init: { method?: 'GET' | 'POST'; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const s = session.get();
  const res = await fetch(`${BASE}/api${path}`, {
    method: init.method ?? 'GET',
    headers: { ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(s ? { authorization: `Bearer ${s.token}` } : {}) },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal: init.signal,
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) {
    if (res.status === 401 && path !== '/auth/login') onUnauthorized();
    throw new ApiError(res.status, data.error ?? 'request_failed');
  }
  return data as T;
}

// --- response types (mirror services/admin-api) ---------------------------------------------------

export type EventStatus = 'pending' | 'processing' | 'done' | 'failed';

export interface EventRow {
  id: string;
  externalId: string;
  source: string;
  type: string;
  status: EventStatus;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EventJob {
  queue: string;
  id: string;
  state: 'created' | 'retry' | 'active' | 'completed' | 'cancelled' | 'failed';
  attempts: number;
  maxAttempts: number;
  createdOn: string;
  completedOn: string | null;
  error: string | null;
  permanent: boolean;
}

export interface EventDetail {
  event: EventRow & { payload: unknown };
  jobs: EventJob[];
  contact: { email: string; plexaiUserId: string | null; ghlContactId: string | null } | null;
  canRetry: boolean;
}

export interface Stats {
  days: number;
  totals: Partial<Record<EventStatus, number>>;
  last24h: { received: number; failed: number; failureRate: number };
  stuck: number;
  bySource: Record<string, number>;
  daily: Array<{ day: string; total: number; failed: number }>;
}

export interface Integration {
  key: 'plexai' | 'ghl' | 'stripe' | 'alerts';
  status: 'ok' | 'degraded' | 'failing' | 'idle';
  completed24h: number;
  failed24h: number;
  retrying: number;
  queued: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
  /** The integration's poller (null for alerts, which has none). */
  poll: {
    lastRunAt: string | null;
    lastSuccessAt: string | null;
    /** Set while the latest run failed. */
    lastError: string | null;
    lastFetched: number;
    lastIngested: number;
  } | null;
}

export interface Mapping {
  key: string;
  kind: 'tag' | 'stage' | 'field';
  ghlName: string;
}
