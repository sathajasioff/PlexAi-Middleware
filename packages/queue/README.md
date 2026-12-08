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
- After the last retry the job stays `failed` in pg-boss.

## Monitoring (workers)

```ts
const queue = new QueueClient({
  connectionString, logger,
  monitoring: { events: prismaEventStatusStore(prisma), alerts: { warnAfterAttempts: 3, throttleSeconds: 600 } },
});
```

For every job with an `eventId` on a monitored queue (all but `notification.sendAlert`):
- `Event.status`: `pending/done → processing` on each attempt (`attempts + 1`), `→ done` on success, `→ failed` on the final failure. `failed` is sticky. `lastError` is a redacted one-liner (`describeError`: no emails, no query strings, no bodies).
- Errors with `retryable === false` (`PermanentJobError`, `ApiError` 4xx, `ContactConflictError`, `PaymentMappingError`, `InvalidJobPayloadError`) stop at once: no retries, event `failed`.
- Every job is settled explicitly (pg-boss `perJobResults`): a failed attempt stores `{error, permanent, attempt}` as the job's output, and a job that gives up stays `failed` in pg-boss for 30 days (`deleteAfterSeconds`), where admin-api's Retry finds it (`boss.retry`).
- Alerts (`notification.sendAlert`, throttled per kind + queue with pg-boss `singletonSeconds`): **warning** when the Nth attempt fails, **critical** on the final failure, **info** when a job that warned later succeeds.
- Monitoring never changes a job's outcome: if a status write or alert publish fails it is only logged.
