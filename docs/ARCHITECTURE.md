# Architecture

## Principles

1. **Single public entry point.** Only `gateway` (webhooks) and `admin-api` (dashboard) are public. Workers have no public URL.
2. **Verify, then queue.** The gateway checks signatures, stores the raw event and enqueues a job. It returns 200 fast and never does slow work inline.
3. **No direct service-to-service calls.** Services communicate through pg-boss queues. A service being down delays work but loses nothing.
4. **Idempotent jobs.** Every job can run twice safely (dedupe on `externalId`, upsert by email / `plexaiUserId`).
5. **Billing is the source of truth for plans.** A plan is activated only after a verified payment event, never from form data alone.
6. **Separate database.** The middleware has its own Postgres. It never connects to PlexAi's database; it uses the PlexAi API and webhooks.
7. **Secrets encrypted at rest** (`packages/security`), never sent to the frontend.

## Main flow: signup → payment → active plan

1. User submits GHL form → GHL workflow webhook → `gateway` stores the `Event` and enqueues `plexai.createUser` (one transaction)
2. `plexai-sync` creates the PlexAi user (status `pending_payment`), links it in `ContactMap` and enqueues the GHL tag / pipeline / custom-field jobs (one transaction); `ghl-sync` applies them, rate-limited
3. Payment provider webhook → `gateway` → `billing.verifyPayment`
4. `billing` re-fetches the object from Stripe and checks it is paid → records the paid period in `Subscription` (plan from the Stripe Price id, dates computed by billing) → enqueues `plexai.activatePlan` and `ghl.applyTags` / `ghl.updatePipeline` / `ghl.updateCustomFields`. A cron sweep expires ended periods
5. Every job keeps its `Event` up to date (`processing` → `done`, attempts, redacted last error). A job still failing on its 3rd attempt raises a warning; failing after max retries (or at once, when retrying can't help, e.g. a 4xx) marks the event `failed` and raises a critical `notification.sendAlert` → Slack / email; a job that succeeds after a warning sends a recovery notice. Alerts are throttled per queue. Failed events show in the dashboard with their failure reason per job; Retry re-queues only the failed jobs (pg-boss keeps finished jobs 30 days)

## Deployment (Railway)

| Service | Railway service | Public | Scale |
|---|---|---|---|
| gateway | web | yes | replicas behind Railway LB |
| admin-api | web | yes (auth) | 1 |
| ghl-sync | worker | no | replicas (respect GHL rate limit) |
| plexai-sync | worker | no | replicas |
| billing | worker | no | 1–2 |
| notification | worker | no | 1 |
| Postgres | Railway Postgres | no | — |
| dashboard | Vercel or Railway | yes | — |

Start with all services in one Railway project, separate from the PlexAi project.
