# scheduler

Worker (no HTTP server). Replaces incoming webhooks: it polls GHL, Stripe and PlexAi for changes,
stores each new item as an `Event` with its job, and runs the periodic checks. It only fetches,
stores and enqueues; the work happens in the other workers (CLAUDE.md rule 3).

## Repeatable jobs

Registered as BullMQ job schedulers on every boot (upsert: replicas never double-fire). Each queue
has global concurrency 1, so a run never overlaps the previous one.

| Scheduler | Queue | Default | Does |
|---|---|---|---|
| `poll-ghl` | `scheduler.pollGhl` | every 60 s | GHL form submissions (`GHL_FORM_IDS`, or every form) → `ghl.form_submitted` + `plexai.createUser` |
| `poll-stripe` | `scheduler.pollStripe` | every 60 s | Stripe Events API (checkout, invoice, refund, payment failed) → `billing.verifyPayment` / `billing.handleRenewal` |
| `poll-plexai` | `scheduler.pollPlexai` | every 300 s | `GET /users?updated_since=`, diffed against `PlexaiUserSnapshot` → `user.registered`, `user.first_login`, `plan.renewed`, `plan.expired`, `plan.cancelled` → `ghl.handlePlexaiEvent` |
| `expiry-sweep` | `billing.expirySweep` | hourly | run by billing |
| `inactivity-check` | `scheduler.inactivityCheck` | daily 06:00 | users whose last login crossed a threshold (`INACTIVITY_THRESHOLDS_DAYS`, 7/14/30) → `user.inactive` |
| `reconcile` | `scheduler.reconcile` | hourly :15 | see below |

## Pollers

- **Cursor** per poller (`PollerCursor`): each run reads from `cursor − POLL_OVERLAP_SECONDS` (120 s)
  so items that reach an API late are not missed. Items seen twice are dropped by `Event.externalId`
  (checked in bulk first). A first run starts `POLL_INITIAL_LOOKBACK_HOURS` (24) back.
- The cursor moves only to the newest item time actually stored, and only after the run succeeded.
  A failed run keeps the cursor and records `lastError` (shown in the dashboard's Connections page).
- Every new item and its job are written in **one transaction** (`Event` + `Outbox` row); the outbox
  relay in this service sends the job to Redis.
- Every API response is validated with zod before use; a shape change fails the run loudly.
- PlexAi users get a 60 s registration grace: a new user not yet linked in `ContactMap` may have
  been created by `plexai-sync` a moment ago, so it is re-read on the next run before deciding it
  registered in PlexAi directly. Deleted users produce no event (EVENTS.md open question 8).
- GHL form fields: `GHL_FORM_FIELD_PLAN`, `GHL_FORM_FIELD_LANGUAGE` (ASSUMPTION: set to the real keys).
  The plan from a form is only a hint for GHL; a plan is activated by billing after payment.

## Reconcile (hourly)

- alerts on outbox rows unsent for longer than `OUTBOX_STUCK_SECONDS` (Redis down?)
- re-sends the jobs of pending events that Redis no longer has (outbox rows are kept for this)
- alerts on pollers that have not succeeded for a while
- queues paid Stripe checkouts that no event knows about (missed by the poller)
- prunes sent outbox rows

## Env

`DATABASE_URL`, `REDIS_URL`, `GHL_LOCATION_ID`, `GHL_PRIVATE_INTEGRATION_TOKEN`, `PLEXAI_API_BASE_URL`,
`PLEXAI_API_KEY`, `STRIPE_SECRET_KEY`; optional `GHL_POLL_INTERVAL_SECONDS`, `STRIPE_POLL_INTERVAL_SECONDS`,
`PLEXAI_POLL_INTERVAL_SECONDS`, `POLL_OVERLAP_SECONDS`, `POLL_INITIAL_LOOKBACK_HOURS`, `GHL_FORM_IDS`,
`GHL_FORM_FIELD_PLAN`, `GHL_FORM_FIELD_LANGUAGE`, `GHL_FORM_DEFAULT_LANGUAGE`, `INACTIVITY_THRESHOLDS_DAYS`,
`INACTIVITY_CHECK_CRON`, `RECONCILE_CRON`, `EXPIRY_SWEEP_CRON`, `SCHEDULE_TZ` (UTC), `OUTBOX_STUCK_SECONDS`.

```bash
npm run dev:scheduler
npm test -w @plexai-mw/scheduler
npm run check:phase7
```
