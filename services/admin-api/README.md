# admin-api

Private API for the dashboard (public URL, admin login required). Reads events and jobs; its only
write to the queue is retrying failed jobs. Holds no third-party API keys.

## Routes (all under `/api`, Bearer session; only `POST /api/auth/login` is open)

| Route | |
|---|---|
| `POST /auth/login` `{email, password}` | → `{token, expiresAt, admin}`. 10 attempts/min/IP. Same timing for unknown emails. |
| `GET /auth/me`, `POST /auth/password` | Current admin; change password (min 12 chars). |
| `GET /events?q=&status=&source=&type=&from=&to=&cursor=&limit=` | Newest first, keyset pagination. `q` matches event id, external id or anything in the payload; an email / PlexAi user id / GHL contact id also brings in the contact's other ids (via `ContactMap`), so an email finds PlexAi events that only carry the user id. |
| `GET /events/:id` | Event + payload, every job it produced, including ones still waiting in the outbox (state, attempts, redacted failure reason, permanent or not), linked contact, `canRetry`. |
| `POST /events/:id/retry` | Re-queues the event's **failed** jobs (BullMQ `job.retry('failed')`, one more attempt each, run now) and sets the event `pending`. 409 when nothing failed. Logged with the admin id. |
| `GET /stats?days=` | Totals by status, last 24 h, stuck (pending/processing > 1 h), by source, per day. |
| `GET /connections` | Read-only health per integration (PlexAi, GHL, Stripe, alerts) from its jobs (BullMQ counts + metrics) and its poller (`PollerCursor`: last run, last success, last error, items fetched / ingested). |
| `GET /mappings` | Read-only GHL tags / stages / custom fields (`GHL_MAPPINGS` in contracts). |
| `GET /health` | DB check, no auth. |

## Auth

- Admins live in `AdminUser` (scrypt hashes). Create one: `npm run admin:create -- you@example.com`
  (password prompted, never a CLI argument). Re-run to reset a password.
- Sessions are HS256 tokens signed with `ADMIN_JWT_SECRET`, `ADMIN_SESSION_HOURS` long. Every request
  re-checks that the admin still exists, so deleting the row ends its sessions.
- CORS allows only `DASHBOARD_ORIGIN`.

## Config

`DATABASE_URL`, `REDIS_URL`, `ADMIN_JWT_SECRET` (≥ 32 chars), `ADMIN_API_PORT` (local) or `PORT` (Railway),
`DASHBOARD_ORIGIN`, `ADMIN_SESSION_HOURS`, `LOGIN_RATE_LIMIT_PER_MINUTE`.

Search scans `Event.payload` as text (fine at current volume; add a trigram index if it grows).
