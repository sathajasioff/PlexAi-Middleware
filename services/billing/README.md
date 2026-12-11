# billing

Worker (no HTTP server). Verifies payments with Stripe and owns `Subscription` state. It is the
**only** producer of `plexai.activatePlan` (CLAUDE.md rule 5).

| Queue | Does |
|---|---|
| `billing.verifyPayment {eventId}` | Loads the stored Stripe event (from the scheduler's Stripe poller) and routes it. `checkout.session.completed` → re-fetch the session, check `complete` + `paid` → record period → activate |
| `billing.handleRenewal {eventId}` | `invoice.paid` with `billing_reason = subscription_cycle` → next period (first invoice ignored: its checkout activated it) |
| `billing.handleExpiry {subscriptionId}` | Period past `endsAt` → `expired`; if nothing else covers the user: `plexai.updateStatus expire` + GHL "expired" |
| `billing.expirySweep` | Repeatable job registered by the scheduler (`EXPIRY_SWEEP_CRON`, default hourly): enqueues `handleExpiry` for due periods. Global concurrency 1 |

Also: a **full** `charge.refunded` marks the period `refunded` and suspends (unless still covered);
`invoice.payment_failed` / `payment_intent.payment_failed` tag the GHL contact "payment failed"
and change no access.

**Rules**
- The Stripe event only says *which* object to look at. Billing re-fetches it from the Stripe API
  (`StripeClient`, API version pinned to `2024-06-20`) and decides on that.
- Plan = the paid Stripe Price (`STRIPE_PRICE_6_MONTHS`, `STRIPE_PRICE_1_YEAR`). Email = session
  `metadata.email`, else the Stripe customer email. Neither comes from form data.
- **One `Subscription` row per paid period**, unique on (`provider`, `providerRef`): replays never add
  time twice. Periods are 6 or 12 calendar months (UTC, clamped to month end), starting at Stripe's
  event time, or at the end of a still-running period.
- Activation is enqueued once (setting `plexaiUserId` and writing the job to the outbox share a transaction; billing runs an outbox relay). If the
  PlexAi user isn't linked yet the payment is still recorded, and the job retries.
- Expiry with no Stripe event behind it records an internal `Event` (`source: billing`, `plan.expired`)
  so follow-up jobs have an event id.

Env: `DATABASE_URL`, `REDIS_URL`, `STRIPE_SECRET_KEY`, `STRIPE_PRICE_6_MONTHS`, `STRIPE_PRICE_1_YEAR`, optional
`WORKER_CONCURRENCY` (2), `STRIPE_API_BASE_URL` (tests only).

```bash
npm run dev:billing
npm test -w @plexai-mw/billing
```
