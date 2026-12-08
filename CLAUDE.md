# CLAUDE.md — PlexAi Middleware

## What this project is
Middleware connecting **PlexAi** (Ciftron's SaaS for real estate investors, hosted on Railway with its own Postgres) and **GoHighLevel (GHL)**.
- GHL = marketing front door (forms, workflows, tags, pipelines)
- PlexAi = the product (user accounts, plans: 6 months / 1 year)
- Middleware = verifies, queues, retries and logs everything between them

The PlexAi backend and database are owned by separate developers. **This repo never connects to PlexAi's database.** It talks to PlexAi only through its API (API key) and its webhooks (HMAC secret). The agreed contract is in `docs/EVENTS.md`.

## Stack
- Node.js 22 LTS (>=22.12, required by pg-boss 12), TypeScript, npm workspaces monorepo
- Postgres (separate Railway Postgres for the middleware), Prisma (`packages/db/prisma/schema.prisma`)
- Queue: pg-boss on the same Postgres
- HTTP: Fastify (gateway, admin-api)
- Validation: zod (`packages/contracts`)
- Logging: pino (`packages/logger`)
- Dashboard: React + Vite, bilingual EN/FR (`apps/dashboard`)
- Deploy: each service = one Railway service; dashboard on Vercel or Railway

## Layout
- `services/gateway` — public webhooks in → verify signature → save event → enqueue → 200 fast
- `services/plexai-sync` — worker: PlexAi API calls
- `services/ghl-sync` — worker: GHL API v2 calls, rate-limited
- `services/billing` — worker: verifies payments, owns subscription state
- `services/notification` — worker: Slack/email alerts
- `services/admin-api` — private API for the dashboard
- `apps/dashboard` — admin frontend
- `packages/*` — shared code (config, logger, db, queue, contracts, security, clients)

## Architecture rules (do not break)
1. Services never call each other directly — only through pg-boss queues. Queue names live in `packages/queue/src/queues.ts`.
2. Only `gateway` and `admin-api` are public. Workers have no HTTP server (except an optional health endpoint).
3. Gateway does no slow work inline: verify → store → enqueue → respond.
4. Every job is idempotent (dedupe on `Event.externalId`, upsert by email / `plexaiUserId`).
5. A plan is activated **only** after a verified payment event from the billing service — never from form data.
6. Secrets: env vars only, stored credentials encrypted with `packages/security`. Never log secrets or send them to the dashboard.
7. Every incoming webhook must pass signature verification (constant-time compare).
8. All event/job payloads are validated with schemas from `packages/contracts`.
9. Respect GHL rate limits in `ghl-sync` (token bucket + retry with backoff on 429).

## Commands
```bash
cp .env.example .env
docker compose up postgres -d
npm install
npm run db:migrate
npm run dev                # build packages, run all backend services (watch mode)
npm run dev:gateway        # one service; dev:<service> for others
npm run build
npm test                   # unit tests; DB integration tests run when DATABASE_URL is set
npm run check:phase1       # Phase 1 "Done when" check (publish -> worker -> retry)
npm run check:phase3       # Phase 3 local end-to-end: GHL signup -> PlexAi user -> GHL tags (mock APIs)
npm run check:phase4       # Phase 4 local end-to-end: payment -> plan + dates; unpaid never activates (mock APIs)
npm run check:phase5       # Phase 5 local end-to-end: PlexAi off -> retries -> alert; back on -> recovery (~2 min, mock APIs)
npm run check:phase6       # Phase 6 local end-to-end: find a user's events, see the failure reason, retry (admin-api over HTTP)
npm run admin:create -- <email>   # create a dashboard admin / reset its password (prompts for the password)
npm run dev:dashboard      # dashboard on http://localhost:5173 (needs admin-api running: npm run dev)
npm run webhook:test -- ghl   # send a signed test webhook to the local gateway (ghl|plexai|stripe [--forged])
```

## How to work in this repo
- Follow `docs/ROADMAP.md` **one phase at a time**. Do not start the next phase until the user approves.
- At the end of each phase: make sure it builds, run the phase's "Done when" check, tick the boxes in `docs/ROADMAP.md`, summarise what was done, and stop for approval.
- Keep changes inside the phase's scope. If something outside it is needed, say so instead of doing it.
- Add or update tests for each job and route you implement.
- When the PlexAi API details are unknown, code against `packages/clients/src/plexaiClient.ts` with the endpoints in `docs/EVENTS.md` and mark assumptions with `// ASSUMPTION:`.
- Commit at the end of each phase with a clear message.
