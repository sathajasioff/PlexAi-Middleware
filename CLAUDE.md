# CLAUDE.md — PlexAi Middleware

## What this project is
Middleware connecting **PlexAi** (Ciftron's SaaS for real estate investors, hosted on Railway with its own Postgres) and **GoHighLevel (GHL)**.
- GHL = marketing front door (forms, workflows, tags, pipelines)
- PlexAi = the product (user accounts, plans: 6 months / 1 year)
- Middleware = polls each system for changes, verifies, queues, retries and logs everything between them

The PlexAi backend and database are owned by separate developers. **This repo never connects to PlexAi's database.** It talks to PlexAi only through its API (API key); there are no incoming webhooks from any system (GHL, Stripe or PlexAi): the scheduler polls them. The agreed contract is in `docs/EVENTS.md`.

## Stack
- Node.js 22 LTS (>=22.12), TypeScript, npm workspaces monorepo
- Postgres (separate Railway Postgres for the middleware), Prisma (`packages/db/prisma/schema.prisma`): the system of record (events log, subscriptions, contact map, poller cursors, outbox)
- Queue + scheduling: BullMQ on Redis (AOF persistence, `noeviction`); repeatable jobs (job schedulers) instead of cron
- HTTP: Fastify (admin-api only)
- Validation: zod (`packages/contracts`)
- Logging: pino (`packages/logger`)
- Dashboard: React + Vite, bilingual EN/FR (`apps/dashboard`)
- Deploy: each service = one Railway service; dashboard on Vercel or Railway

## Layout
- `services/scheduler` — registers the repeatable jobs and runs the pollers (GHL form submissions, Stripe events, PlexAi users updated since), the daily inactivity check and the hourly reconcile; stores each new item as an Event with its job (outbox); relays the outbox to Redis
- `services/plexai-sync` — worker: PlexAi API calls
- `services/ghl-sync` — worker: GHL API v2 calls, rate-limited
- `services/billing` — worker: verifies payments, owns subscription state
- `services/notification` — worker: Slack/email alerts
- `services/admin-api` — private API for the dashboard
- `apps/dashboard` — admin frontend
- `packages/*` — shared code (config, logger, db, queue, contracts, security, clients)

## Architecture rules (do not break)
1. Services never call each other directly — only through BullMQ queues. Queue names live in `packages/queue/src/queues.ts`.
2. Only `admin-api` is public. Every other service has no HTTP server (except an optional health endpoint).
3. Pollers only fetch, store and enqueue: each new item becomes an Event plus its job in one Postgres transaction (`publish(..., { outbox })`); the work happens in the workers. A job published together with a database change always goes through the outbox, never straight to Redis.
4. Every job is idempotent (dedupe on `Event.externalId`, upsert by email / `plexaiUserId`). Each poller keeps a cursor (`PollerCursor`) and re-reads a small overlap; re-read items are dropped by `Event.externalId`.
5. A plan is activated **only** after a verified payment event from the billing service — never from form data.
6. Secrets: env vars only, stored credentials encrypted with `packages/security`. Never log secrets or send them to the dashboard.
7. Every external API response is validated with a zod schema before use (`requestParsed`); a response that does not match fails loudly instead of being guessed at.
8. All event/job payloads are validated with schemas from `packages/contracts`.
9. Respect GHL rate limits in `ghl-sync` (token bucket + retry with backoff on 429).

## Commands
```bash
cp .env.example .env
docker compose up postgres redis -d
npm install
npm run db:migrate
npm run dev                # build packages, run all backend services (watch mode)
npm run dev:scheduler      # one service; dev:<service> for others
npm run build
npm test                   # unit tests; integration tests run when DATABASE_URL / REDIS_URL are set
npm run check:phase1       # Phase 1 "Done when" check (publish -> worker -> retry -> repeatable job)
# checks 3-7 drive the pollers against mock APIs on their own Redis prefix; stop `npm run dev` first
npm run check:phase3       # Phase 3 local end-to-end: GHL signup -> PlexAi user -> GHL tags (mock APIs)
npm run check:phase4       # Phase 4 local end-to-end: payment -> plan + dates; unpaid never activates (mock APIs)
npm run check:phase5       # Phase 5 local end-to-end: PlexAi off -> retries -> alert; back on -> recovery (~2 min, mock APIs)
npm run check:phase6       # Phase 6 local end-to-end: find a user's events, see the failure reason, retry (admin-api over HTTP)
npm run check:phase7       # Phase 7: each poller picks a record up once, cursors move, restarts (scheduler, Redis) lose nothing
npm run admin:create -- <email>   # create a dashboard admin / reset its password (prompts for the password)
npm run dev:dashboard      # dashboard on http://localhost:5173 (needs admin-api running: npm run dev)
```

## How to work in this repo
- Follow `docs/ROADMAP.md` **one phase at a time**. Do not start the next phase until the user approves.
- At the end of each phase: make sure it builds, run the phase's "Done when" check, tick the boxes in `docs/ROADMAP.md`, summarise what was done, and stop for approval.
- Keep changes inside the phase's scope. If something outside it is needed, say so instead of doing it.
- Add or update tests for each job and route you implement.
- When the PlexAi API details are unknown, code against `packages/clients/src/plexaiClient.ts` with the endpoints in `docs/EVENTS.md` and mark assumptions with `// ASSUMPTION:`.
- Commit at the end of each phase with a clear message.
