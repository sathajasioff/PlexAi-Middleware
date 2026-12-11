# plexai-sync

Worker (no HTTP server). Consumes `plexai.*` jobs and calls the PlexAi API.

| Queue | Does | Then enqueues |
|---|---|---|
| `plexai.createUser` | `POST /users` (status `pending_payment`), links `ContactMap` | `ghl.updateCustomFields` (plexai_user_id, status); if pending: `ghl.applyTags` (pending payment) + `ghl.updatePipeline` (Pending Payment) |
| `plexai.updateStatus` | `PATCH /users/:id/status` | — |
| `plexai.activatePlan` | `POST /users/:id/plan` (Idempotency-Key = subscriptionId); billing is its only producer | — |

Idempotent: a user already linked in `ContactMap` is not created again; `Idempotency-Key` = event id;
a `409` links the existing PlexAi user (an existing paying user is never tagged "pending payment").
The link and the follow-up jobs (written to the outbox) commit in one transaction; this service runs
an outbox relay.

Env: `DATABASE_URL`, `REDIS_URL`, `PLEXAI_API_BASE_URL`, `PLEXAI_API_KEY`, optional `WORKER_CONCURRENCY` (5).

```bash
npm run dev:plexai-sync
npm test -w @plexai-mw/plexai-sync
```
