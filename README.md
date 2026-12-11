# PlexAi Middleware

Secure, logged bridge between **PlexAi** and **GoHighLevel (GHL)**, built as a microservices monorepo.

- GHL = marketing front door (forms, workflows, pipelines)
- PlexAi = the product (accounts, plans)
- Middleware = polls each side for changes, verifies, queues, retries and logs everything that passes between them

## Structure

```
plexai-middleware/
├── services/                 # independently deployable services (one Railway service each)
│   ├── scheduler/            # repeatable jobs: poll GHL / Stripe / PlexAi → log → queue; reconcile; outbox relay
│   ├── plexai-sync/          # worker: create user, activate plan, update status in PlexAi
│   ├── ghl-sync/             # worker: contacts, tags, pipeline, custom fields in GHL (rate-limited)
│   ├── billing/              # worker: verify payments, own subscription state
│   ├── notification/         # worker: Slack / email alerts on failures
│   └── admin-api/            # private API for the dashboard
├── apps/
│   └── dashboard/            # admin frontend (React + Vite, EN/FR)
├── packages/                 # shared code, imported by services
│   ├── config/               # env validation
│   ├── logger/               # structured logs with event_id
│   ├── db/                   # Prisma schema + migrations (middleware Postgres)
│   ├── queue/                # BullMQ (Redis) wrapper, queue names, outbox relay
│   ├── contracts/            # event/job schemas (zod)
│   ├── security/             # encryption, admin passwords + sessions
│   └── clients/              # GHL, PlexAi and Stripe API clients (responses validated with zod)
├── docs/                     # architecture, event catalog, developer integration spec
├── docker-compose.yml        # local dev
└── .env.example
```

## How services talk

Nothing calls the middleware: the scheduler polls GHL, Stripe and PlexAi. Services never call each
other directly. They communicate through **BullMQ queues on Redis**; Postgres stays the system of
record (events, subscriptions, contact map, cursors, outbox):

```
GHL / Stripe / PlexAi APIs
        ▲ poll (cursor + overlap)
        │
    scheduler ──► events table + outbox (one transaction) ──► relay ──► Redis queues
                                                                          │
                          ┌───────────────┬───────────────┬───────────────┤
                          ▼               ▼               ▼               ▼
                       billing      plexai-sync       ghl-sync      notification
```

Each worker can be scaled on its own (more Railway replicas) without touching the others.

## Local development

```bash
cp .env.example .env
docker compose up postgres redis -d
npm install
npm run db:migrate
npm run dev           # every backend service; or dev:scheduler, dev:billing, ...
```

See `docs/ARCHITECTURE.md` and `docs/EVENTS.md`.
