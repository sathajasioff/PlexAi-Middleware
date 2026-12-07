# @plexai-mw/queue

pg-boss (v12, on the middleware Postgres, schema `pgboss`) behind a small typed wrapper.

```ts
import { QueueClient, QUEUES } from '@plexai-mw/queue';

const queue = new QueueClient({ connectionString: config.DATABASE_URL, logger });
await queue.start([QUEUES.plexaiCreateUser]);              // creates/updates queue + retry policy

await queue.publish(QUEUES.plexaiCreateUser, { eventId, email, name, language: 'en' }); // validated
await queue.subscribe(QUEUES.plexaiCreateUser, async (data, ctx) => {
  // throw to fail the attempt -> retried with exponential backoff
});
```

- Queue names + per-queue retry policy: `src/queues.ts`. Payload schemas: `@plexai-mw/contracts` (`JobSchemas`).
- Default policy: 5 retries, 10s base delay, exponential backoff with jitter, capped at 10 min. GHL queues: 8 retries.
- After the last retry the job stays `failed` in pg-boss. Marking `Event` failed and alerting is Phase 5.
