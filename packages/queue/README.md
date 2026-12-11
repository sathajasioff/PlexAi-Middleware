# @plexai-mw/queue

BullMQ (on Redis) behind a small typed wrapper, plus the transactional outbox relay.

```ts
import { QueueClient, QUEUES } from '@plexai-mw/queue';

const queue = new QueueClient({ redisUrl: config.REDIS_URL, logger });
await queue.start([QUEUES.plexaiCreateUser]);

await queue.publish(QUEUES.plexaiCreateUser, { eventId, email, name, language: 'en' }); // validated, straight to Redis
await queue.subscribe(QUEUES.plexaiCreateUser, async (data, ctx) => {
  // throw to fail the attempt -> retried with exponential backoff
});
await queue.schedule(QUEUES.schedulerPollGhl, 'poll-ghl', { everyMs: 60_000 }, {}); // repeatable job (or { pattern, tz })
```

- Queue names + per-queue retry policy: `src/queues.ts`. Payload schemas: `@plexai-mw/contracts` (`JobSchemas`).
- Default policy: 5 retries, 10s base delay, exponential backoff with ±20% jitter, capped at 10 min. GHL queues: 8 retries. Each attempt times out after `expireInSeconds`.
- Finished jobs (completed and failed) are kept 30 days (`removeOnComplete/removeOnFail: { age }`). A failed job keeps only its redacted error (`failedReason`), no stack trace.
- `jobId` makes a publish idempotent: a job id that still exists is not added again. `dedupe: { key, ttlSeconds }` drops repeats within a window.
- Every job with an `eventId` is indexed under its Event in Redis (`eventJobRefs`), which is how admin-api lists an Event's jobs.

## Transactional outbox

A job published together with a database change must not be lost if the process dies between the
commit and the enqueue, nor sent if the transaction rolls back. Write it to the outbox instead:

```ts
await prisma.$transaction(async (tx) => {
  await tx.contactMap.update(...);
  await queue.publish(QUEUES.ghlApplyTags, data, { outbox: prismaOutbox(tx) }); // a row in "Outbox"
});
```

`OutboxRelay` (run by every service that writes outbox rows) claims unsent rows with
`FOR UPDATE SKIP LOCKED`, adds each to Redis with **job id = row id** (so a row sent twice is still
one job) and marks it sent. While Redis is down rows simply wait; the scheduler's hourly reconcile
alerts if they wait too long.

## Monitoring (workers)

```ts
const queue = new QueueClient({
  redisUrl, logger,
  monitoring: { events: prismaEventStatusStore(prisma), alerts: { warnAfterAttempts: 3, throttleSeconds: 600 } },
});
```

For every job with an `eventId` on a monitored queue (all but `notification.sendAlert`):
- `Event.status`: `pending/done → processing` on each attempt (`attempts + 1`), `→ done` on success, `→ failed` on the final failure. `failed` is sticky. `lastError` is a redacted one-liner (`describeError`: no emails, no query strings, no bodies).
- Errors with `retryable === false` (`PermanentJobError`, `ApiError` 4xx, `ContactConflictError`, `PaymentMappingError`, `InvalidJobPayloadError`) stop at once (BullMQ `UnrecoverableError`): no retries, event `failed`.
- A job that gives up stays in BullMQ's `failed` set for 30 days, where admin-api's Retry finds it (`job.retry`, one more attempt). `jobFailure(job)` gives `{error, permanent, attempt}`.
- Alerts (`notification.sendAlert`, throttled per kind + queue with BullMQ deduplication): **warning** when the Nth attempt fails, **critical** on the final failure, **info** when a job that warned later succeeds.
- Monitoring never changes a job's outcome: if a status write or alert publish fails it is only logged.
