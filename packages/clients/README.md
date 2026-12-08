# @plexai-mw/clients

Typed HTTP clients for the external APIs. Built on the global `fetch` (Node 22).

| Client | API | Auth |
|---|---|---|
| `PlexaiClient` | PlexAi REST, endpoints from `docs/EVENTS.md` §2 (proposal) | `Bearer PLEXAI_API_KEY` |
| `GhlClient` | GHL API v2 (`Version: 2021-07-28`) | `Bearer <token>` from a token provider |
| `StripeClient` | Stripe API, read-only, version pinned `2024-06-20` | `Bearer STRIPE_SECRET_KEY` |

Shared behaviour (`http.ts`):
- per-attempt timeout (15 s default), combined with the job's abort signal
- `ApiError { status, retryable, code }`: 429 / 5xx / network / timeout are `retryable`. Jobs just
  throw it: retryable errors are retried by pg-boss with backoff, other 4xx fail the job at once
  (Event `failed` + alert, see `@plexai-mw/queue` monitoring). Error messages never contain request headers; the
  response body is kept on `err.body` but hidden from loggers (may contain personal data)
- 429: retried in-process up to 2 times honouring `Retry-After` (≤ 30 s), then left to the job retry
- `beforeRequest` hook before every attempt: ghl-sync plugs its token bucket in here

Idempotency: `PlexaiClient.createUser` / `activatePlan` send `Idempotency-Key` when given one
(plexai-sync passes the event id, stable across retries). `createUser` treats `409 user_exists` as
"existing user" and returns its id.

`// ASSUMPTION:` markers flag API details still to confirm (PlexAi 409 body, GHL custom field keys).
