# @plexai-mw/logger

pino JSON logger with `service` on every line, secret redaction, and `eventId` correlation.

```ts
const log = createLogger('ghl-sync');
await withLogContext({ eventId }, async () => {
  log.info('anything logged in here, at any depth, carries eventId');
});
forEvent(log, eventId).info('or bind it explicitly');
```

The queue package runs every job handler inside `withLogContext({ eventId, jobId, queue, attempt })`.
