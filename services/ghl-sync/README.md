# ghl-sync

Worker (no HTTP server). Consumes `ghl.*` jobs and calls the GHL API v2, rate-limited.

| Queue | Does |
|---|---|
| `ghl.upsertContact` | `POST /contacts/upsert` by email, links `ContactMap` |
| `ghl.applyTags` | add / remove tags |
| `ghl.updatePipeline` | upsert the contact's opportunity in a stage of `GHL_PIPELINE_ID` (skipped if unset) |
| `ghl.updateCustomFields` | set contact custom fields by key |
| `ghl.handlePlexaiEvent` | apply a stored PlexAi event (from the PlexAi poller): tags + fields per event (`ghlChangesFor`) |

- **Contact resolution:** id in the job → `ContactMap` by email → GHL upsert by email (then remembered).
  Never creates duplicates.
- **Rate limit:** one token bucket per process (`GHL_RATE_LIMIT_PER_10S`, default 80 of GHL's 100 per
  10 s). 429s are retried after `Retry-After`, then by the job's backoff (8 retries).
- **Names** written to GHL (tags, stage names, custom field keys) are in
  `packages/contracts/src/ghlLabels.ts`; create them in the GHL location first.
- **Token:** `tokenManager.ts` serves the private integration token; OAuth comes later.

Env: `DATABASE_URL`, `REDIS_URL`, `GHL_LOCATION_ID`, `GHL_PRIVATE_INTEGRATION_TOKEN`, optional `GHL_API_BASE_URL`,
`GHL_PIPELINE_ID`, `GHL_RATE_LIMIT_PER_10S`, `WORKER_CONCURRENCY`.

```bash
npm run dev:ghl-sync
npm test -w @plexai-mw/ghl-sync
```
