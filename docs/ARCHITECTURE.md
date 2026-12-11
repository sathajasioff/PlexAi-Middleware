# Architecture

## Principles

1. **Nothing comes in; the middleware polls.** There are no incoming webhooks. The `scheduler` service asks GHL (form submissions), Stripe (Events API) and PlexAi (`GET /users?updated_since=`) for what changed since its last run. Only `admin-api` (dashboard) is public; every other service has no public URL.
2. **Fetch, store, queue.** A poller only fetches changes, stores each new one as an `Event` together with its job (one Postgres transaction, via the outbox) and moves its cursor. All real work happens in the workers.
3. **No direct service-to-service calls.** Services communicate through BullMQ queues on Redis. A service being down delays work but loses nothing.
4. **Postgres is the system of record.** Events log, subscriptions, contact map, poller cursors, PlexAi user snapshots and the outbox live in Postgres. Redis holds the queues and schedules only, with AOF persistence and `noeviction`, and the hourly reconcile re-sends from Postgres anything Redis lost.
5. **Idempotent jobs.** Every job can run twice safely (dedupe on `Event.externalId`, upsert by email / `plexaiUserId`). Pollers re-read a small overlap on every run; re-read items are dropped by `externalId`.
6. **Billing is the source of truth for plans.** A plan is activated only after a verified payment, never from form data alone.
7. **Separate database.** The middleware has its own Postgres. It never connects to PlexAi's database; it only uses the PlexAi API.
8. **Secrets encrypted at rest** (`packages/security`), never sent to the frontend. Every external API response is validated with zod before use.

## Main flow: signup → payment → active plan

1. User submits the GHL form → `scheduler` (poll-ghl, every minute) fetches the submission → stores the `Event` and its `plexai.createUser` job in one transaction (outbox) → the outbox relay sends the job to Redis
2. `plexai-sync` creates the PlexAi user (status `pending_payment`), links it in `ContactMap` and writes the GHL tag / pipeline / custom-field jobs to the outbox (one transaction); `ghl-sync` applies them, rate-limited
3. The user pays → `scheduler` (poll-stripe, every minute) fetches the Stripe event → `Event` + `billing.verifyPayment`
4. `billing` re-fetches the object from Stripe and checks it is paid → records the paid period in `Subscription` (plan from the Stripe Price id, dates computed by billing) → `plexai.activatePlan` and the GHL jobs (outbox). An hourly expiry check (scheduled by the scheduler, run by billing) expires ended periods
5. Changes made in PlexAi itself → `scheduler` (poll-plexai, every 5 minutes) diffs each changed user against its snapshot → `user.registered`, `user.first_login`, `plan.renewed`, `plan.expired`, `plan.cancelled` events → `ghl.handlePlexaiEvent`. A daily check turns long absences into `user.inactive`
6. Every job keeps its `Event` up to date (`processing` → `done`, attempts, redacted last error). A job still failing on its 3rd attempt raises a warning; failing after max retries (or at once, when retrying can't help, e.g. a 4xx) marks the event `failed` and raises a critical `notification.sendAlert` → Slack / email; a job that succeeds after a warning sends a recovery notice. Alerts are throttled per queue. Failed events show in the dashboard with their failure reason per job; Retry re-queues only the failed jobs (BullMQ keeps finished jobs 30 days)
7. Hourly reconcile: alerts on outbox rows stuck unsent and on pollers that stopped succeeding, re-sends jobs of pending events that Redis lost, and queues paid Stripe checkouts that no event knows about

## Repeatable jobs (scheduler)

| Scheduler id | Queue | When |
|---|---|---|
| `poll-ghl` | `scheduler.pollGhl` | every 60 s |
| `poll-stripe` | `scheduler.pollStripe` | every 60 s |
| `poll-plexai` | `scheduler.pollPlexai` | every 300 s |
| `expiry-sweep` | `billing.expirySweep` (run by billing) | hourly, `0 * * * *` |
| `inactivity-check` | `scheduler.inactivityCheck` | daily, `0 6 * * *` |
| `reconcile` | `scheduler.reconcile` | hourly, `15 * * * *` |

Stored in Redis and upserted on every scheduler boot, so replicas never double-fire. Each queue runs with global concurrency 1: two runs of the same poller never overlap.

## Deployment (Railway)

| Service | Railway service | Public | Scale |
|---|---|---|---|
| admin-api | web | yes (auth) | 1 |
| scheduler | worker | no | 1 (more is safe: global concurrency 1 per poller) |
| ghl-sync | worker | no | replicas (respect GHL rate limit) |
| plexai-sync | worker | no | replicas |
| billing | worker | no | 1–2 |
| notification | worker | no | 1 |
| Postgres | Railway Postgres | no | — |
| Redis | Railway Redis, AOF on, `maxmemory-policy noeviction` | no | — |
| dashboard | Vercel or Railway | yes | — |

The outbox relay runs inside every service that writes outbox rows (scheduler, plexai-sync, billing); relays share the work safely (`FOR UPDATE SKIP LOCKED`).

Start with all services in one Railway project, separate from the PlexAi project.
