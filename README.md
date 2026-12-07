# PlexAi Middleware

Secure, logged bridge between **PlexAi** and **GoHighLevel (GHL)**, built as a microservices monorepo.

- GHL = marketing front door (forms, workflows, pipelines)
- PlexAi = the product (accounts, plans)
- Middleware = verifies, queues, retries and logs everything that passes between them

## Structure

```
plexai-middleware/
├── services/                 # independently deployable services (one Railway service each)
│   ├── gateway/              # public webhooks in: GHL, PlexAi, payments → verify → log → queue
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
│   ├── queue/                # pg-boss wrapper + queue names
│   ├── contracts/            # event/job schemas (zod)
│   ├── security/             # HMAC verification, encryption
│   └── clients/              # GHL + PlexAi API clients
├── docs/                     # architecture, event catalog, developer integration spec
├── docker-compose.yml        # local dev
└── .env.example
```

## How services talk

Services never call each other directly. They communicate through **queues in Postgres (pg-boss)**:

```
GHL / PlexAi / Stripe
        │ webhook
        ▼
    gateway ──► events table + queue
                    │
     ┌──────────────┼───────────────┬──────────────┐
     ▼              ▼               ▼              ▼
 billing      plexai-sync       ghl-sync     notification
```

Each worker can be scaled on its own (more Railway replicas) without touching the others.

## Local development

```bash
cp .env.example .env
docker compose up postgres -d
npm install
npm run db:migrate
npm run dev:gateway   # and other dev:* scripts
```

See `docs/ARCHITECTURE.md` and `docs/EVENTS.md`.
