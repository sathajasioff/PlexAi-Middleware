# @plexai-mw/db

Middleware Postgres: Prisma schema, migrations and client. Separate from PlexAi's database.

```ts
import { getPrisma } from '@plexai-mw/db';
const prisma = getPrisma(); // lazy per-process singleton
```

- `npm run db:migrate` (root): create/apply migrations in `prisma/migrations`
- `npm run build` here runs `prisma generate` before `tsc`
- pg-boss keeps its tables in the separate `pgboss` schema, so Prisma never sees them
