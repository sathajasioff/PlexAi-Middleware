# gateway

The only public entry point for webhooks: **verify → store → enqueue → 200**. No slow work inline.

| Route | Verification | Stored as `Event.externalId` | Enqueues |
|---|---|---|---|
| `GET /health` | none (not rate-limited) | | 503 if the DB is unreachable |
| `POST /webhooks/plexai` | `X-PlexAi-Timestamp` + `X-PlexAi-Signature: sha256=…` over `"<ts>.<body>"`, ±5 min | `plexai:<id>` | `ghl.handlePlexaiEvent` |
| `POST /webhooks/ghl` | `X-Webhook-Secret` (constant-time) | `ghl:<sha256(body)>` | `plexai.createUser` |
| `POST /webhooks/payments` | `Stripe-Signature` (`t=…,v1=…`), ±5 min | `stripe:<evt id>` | `billing.verifyPayment` (handled types only; others are acknowledged and ignored) |

Responses: `200 {received, eventId, duplicate}` · `401 invalid_signature` · `400 invalid_payload | invalid_json` · `413` (> 1 MB) · `429 rate_limited` · `503 not_configured` (payments without `STRIPE_WEBHOOK_SECRET`).

- The event row and its job are written in **one transaction** (`ingest.ts`), so an event can never be stored without its job.
- Duplicates (same `externalId`) get `200` with `duplicate: true` and are not enqueued again, so providers stop retrying.
- Bodies are kept as raw bytes until the signature is verified.
- Rate limit: `RATE_LIMIT_PER_MINUTE` per client IP (default 600), in memory per replica.

Run: `npm run dev:gateway` (port `PORT`, default 4000). Try it: `npm run webhook:test -- ghl`.
