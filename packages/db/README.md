# @plexai-mw/db

Middleware Postgres: Prisma schema, migrations and client. Separate from PlexAi's database.

```ts
import { getPrisma } from '@plexai-mw/db';
const prisma = getPrisma(); // lazy per-process singleton
```

- `npm run db:migrate` (root): create/apply migrations in `prisma/migrations`
- `npm run build` here runs `prisma generate` before `tsc`
- Queues live in Redis (BullMQ), not here. Postgres keeps what must not be lost: events, subscriptions,
  contact map, poller cursors (`PollerCursor`), PlexAi user snapshots and the outbox (`Outbox`)
- `prismaOutbox(tx)` writes a job inside a transaction; `prismaOutboxStore(db)` is what the relay reads
