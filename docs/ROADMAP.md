# Roadmap

Build one phase at a time. Each phase ends with a working, testable result and a stop for approval.

## Phase 0 — Spec & setup
- [ ] Finalise `docs/EVENTS.md` with PlexAi developers (API endpoints, `GET /users?updated_since=`, staging env) — proposal v2 (polling, Phase 7) written, awaiting PlexAi review
- [x] Decide payment provider (Stripe or GHL Payments) → **Stripe**
- [ ] Railway project + middleware Postgres created
- [ ] `.env` filled with test credentials — middleware-owned secrets generated; GHL / PlexAi / Stripe test keys pending

**Done when:** spec agreed; `npm install` and `npm run db:migrate` work locally.

## Phase 1 — Shared foundation
- [x] `packages/config` — zod-validated env
- [x] `packages/logger` — pino with `eventId` correlation
- [x] `packages/db` — Prisma client + first migration
- [x] `packages/security` — HMAC verify (constant-time), AES-256-GCM encrypt/decrypt (webhook verification removed in Phase 7)
- [x] `packages/queue` — pg-boss publish/subscribe, queue names, retry + backoff policy (moved to BullMQ on Redis in Phase 7)
- [x] `packages/contracts` — zod schemas for all events in `docs/EVENTS.md`

**Done when:** a script publishes a job, a dummy worker processes it, and a forced failure is retried.

## Phase 2 — Gateway *(superseded by Phase 7: no incoming webhooks; the gateway was replaced by the scheduler's pollers)*
- [x] `/health`, `/webhooks/ghl`, `/webhooks/plexai`, `/webhooks/payments`
- [x] Signature verification per source
- [x] Save to `Event`, reject duplicates (`externalId`), enqueue, respond 200 fast
- [x] Rate limiting

**Done when:** a real GHL workflow webhook lands in `Event`; unsigned/fake requests are rejected.

## Phase 3 — Core sync workers
- [x] `packages/clients` — GHL v2 client + PlexAi client
- [x] `ghl-sync` — upsert contact, tags, pipeline stage, custom fields; rate limiter
- [x] `plexai-sync` — create user (`pending_payment`), update status
- [x] `ContactMap` dedupe

**Done when:** GHL form signup → PlexAi user created → GHL contact tagged, end to end in staging.
— local rehearsal passes (`npm run check:phase3`, rewritten in Phase 7: the GHL poller picks up the signup; real queue, workers and clients against mock PlexAi/GHL APIs); staging run pending PlexAi staging API + GHL test credentials.

## Phase 4 — Billing
- [x] Payment provider adapter(s) — Stripe (re-fetches every object; plan from Price id)
- [x] `verifyPayment` → update `Subscription` → enqueue `plexai.activatePlan` + GHL tag/pipeline jobs
- [x] Renewal + scheduled expiry jobs (also: full refund → suspend, failed payment → GHL tag)

**Done when:** a test payment activates the correct plan with correct dates; an unpaid form never activates anything.
— local rehearsal passes (`npm run check:phase4`, rewritten in Phase 7: the Stripe poller reads the Events API; real queue/workers, mock Stripe/PlexAi/GHL); run with Stripe test mode + PlexAi staging pending credentials.

## Phase 5 — Failures & alerts
- [x] Mark events `failed` after max retries (also: `processing`/`done`, attempts + redacted last error; errors that retrying can't fix fail at once)
- [x] `notification` — Slack + email alerts (warning while retrying, critical when failed, info on recovery; throttled per queue)

**Done when:** PlexAi staging API turned off → retries → alert; turned back on → recovery.
— local rehearsal passes (`npm run check:phase5`, rewritten in Phase 7: GHL poller, real queue/workers/notification, real retry delays, mock PlexAi/GHL/Slack); run against PlexAi staging + a real Slack webhook pending credentials.

## Phase 6 — Admin API & dashboard
- [x] `admin-api` — auth, events list/filter, retry, connections, mappings, stats (connections + mappings read-only, decided in Phase 6)
- [x] `dashboard` — Login, Overview, Events (Retry), Connections, Mappings, Settings; EN/FR

**Done when:** any user's events can be found, failure reason seen, and retried from the dashboard.
— local rehearsal passes (`npm run check:phase6`, rewritten in Phase 7: admin-api over HTTP as the dashboard calls it, GHL poller, real queue/workers, mock PlexAi/GHL); dashboard pages checked in a browser (EN + FR, incl. Retry). Staging run pending credentials.

## Phase 7 — Polling & BullMQ migration
- [x] Remove all incoming webhooks: `services/gateway` deleted, webhook signature code and secrets removed; only `admin-api` is public
- [x] Redis + BullMQ replace pg-boss in `packages/queue` (same API: schemas, retry policy, Event status + alerts, manual retry); Redis in docker-compose with AOF persistence and `noeviction`
- [x] Transactional outbox: jobs published together with a database change are written to Postgres in the same transaction and relayed to Redis (job id = row id, so re-sends are no-ops)
- [x] `services/scheduler` — repeatable jobs (BullMQ job schedulers): poll-ghl (1 min, form submissions), poll-stripe (1 min, Events API), poll-plexai (5 min, `GET /users?updated_since=`), billing expiry check (hourly), inactivity check (daily), reconcile (hourly)
- [x] A cursor per poller (`PollerCursor`) with a re-read overlap; PlexAi changes diffed against a per-user snapshot into events; every external response validated with zod
- [x] admin-api + dashboard read jobs from BullMQ; Connections shows each poller's last run
- [x] `CLAUDE.md`, `docs/EVENTS.md` (PlexAi only needs `updated_since`; open question: deleted users must appear in it), checks 1–6 rewritten to drive the pollers
- [ ] Verify the GHL form submissions endpoint and field keys with real GHL credentials (coded as `ASSUMPTION`)

**Done when:** each poller picks a record up exactly once, its cursor moves forward, a restart does not reprocess anything, and Redis restarts with nothing lost.
— passes locally (`npm run check:phase7`: real scheduler, Postgres and the docker compose Redis, which the check restarts and stops; mock GHL/Stripe/PlexAi APIs). Real-API run pending credentials.

## Phase 8 — Hardening & launch
- [ ] Load test (burst of hundreds of signups), confirm GHL limits hold
- [ ] Security review (secrets, HTTPS, dashboard auth)
- [ ] Deploy to Railway (scheduler + workers + admin-api, Redis with persistence; optionally one combined worker first)
- [ ] Run in parallel with the current setup, compare, then switch over

**Done when:** production flow live, the old setup turned off.

## Later
- [ ] GHL OAuth / Marketplace app (if PlexAi customers connect their own GHL)
- [ ] More PlexAi usage events for nurture workflows
- [ ] Scale/split workers based on traffic
