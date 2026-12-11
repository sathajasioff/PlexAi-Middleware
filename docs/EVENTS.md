# Event & API contract — PlexAi ⇄ Middleware

**Status: PROPOSAL v2 (polling), awaiting review by the PlexAi backend team.**
Machine-readable version: `packages/contracts` (zod). Anything changed here must change there too.

The middleware never touches PlexAi's database. It talks to PlexAi only through PlexAi's REST API,
authenticated with an API key (section 2). **PlexAi sends no webhooks and signs nothing**: the
middleware asks PlexAi for changed users every few minutes (`GET /users?updated_since=`, section 2.3)
and works out the events itself (section 1). GHL and Stripe are polled the same way (section 3).

---

## 1. PlexAi changes: polled by the middleware

### 1.1 How it works

| | |
|---|---|
| Call | `GET /users?updated_since=<cursor - 2 min>` (section 2.3), every 5 minutes |
| Cursor | The `updatedAt` of the newest user processed, stored by the middleware. A run only fetches what changed since the last one. |
| Overlap | Each run re-reads the last 2 minutes, in case a change became visible late. Users seen twice are skipped. |
| Diff | The middleware keeps a small snapshot per user (status, plan, plan end, first/last login, deletion) and compares each fetched user with it. |
| Duplicates | Every derived event has a deterministic id (e.g. `plexai:first_login:<userId>`), so a change is never turned into two events. |

What PlexAi must guarantee: **every change to a field listed in 2.3 bumps `updatedAt`**, including
logins (`lastLoginAt`) and deletions (open question 8).

### 1.2 Events the middleware derives

| `type` | Derived when | `data` |
|---|---|---|
| `user.registered` | A user is seen for the first time and was **not** created by the middleware (no GHL signup links it) | `userId`, `email`, `name`, `phone`, `language` |
| `user.first_login` | `firstLoginAt` is set for the first time | `userId`, `at` |
| `user.inactive` | Daily check: `lastLoginAt` older than 7 / 14 / 30 days (configurable). Once per threshold per absence. | `userId`, `days` |
| `plan.renewed` | `planEndsAt` moved later, and the middleware did not set it itself (its own activations are not reported back) | `userId`, `plan`, `endsAt` |
| `plan.expired` | `status` became `expired` | `userId`, `plan` |
| `plan.cancelled` | `status` became `cancelled` | `userId`, `reason` |

A deleted user (`deletedAt` set) produces no event yet; the snapshot keeps the deletion. Each event
goes to ghl-sync, which applies the matching tags, pipeline stage and fields.

Envelope stored per event (and validated by `PlexaiEventSchema`):
```json
{ "id": "plexai:first_login:usr_123", "type": "user.first_login",
  "occurredAt": "2026-01-31T12:00:00Z", "data": { "userId": "usr_123", "at": "2026-01-31T12:00:00Z" } }
```

Common types: `plan` is `6_months` | `1_year`. Timestamps are ISO-8601 with an offset. `email` is compared case-insensitively.

---

## 2. API: middleware → PlexAi

### 2.1 General

| | |
|---|---|
| Base URL | staging + prod, to be provided by PlexAi |
| Auth | `Authorization: Bearer <PLEXAI_API_KEY>`, one key per environment, server-to-server only |
| Idempotency | `POST` requests send `Idempotency-Key: <uuid>`. Please return the original result when a key is repeated within 24 h. |
| Errors | `{ "error": { "code": "string", "message": "string" } }` with a meaningful HTTP status |
| Retries | The middleware retries `429`, `5xx` and timeouts with backoff. It does **not** retry other `4xx`. Please send `Retry-After` with `429`. |

User `status` values: `pending_payment` | `active` | `suspended` | `expired` | `cancelled`.

### 2.2 Endpoints

**`POST /users`**: create a user who signed up through GHL. They cannot use the product until a plan is activated.
```json
// request
{ "email": "jane@example.com", "name": "Jane Doe", "phone": "+15145550000",
  "language": "fr", "ghlContactId": "abc123" }
// 201
{ "id": "usr_123", "email": "jane@example.com", "status": "pending_payment" }
// 409 if the email already exists — please include the existing id:
{ "error": { "code": "user_exists", "message": "..." }, "id": "usr_123" }
```
How the user sets a password (invite email, magic link…) is up to PlexAi. Please tell us which, so GHL messaging matches.

**`GET /users?email=<email>`** *(new, proposed)*: look up a user by email. It lets the middleware link existing users without guessing.
```json
// 200
{ "id": "usr_123", "email": "jane@example.com", "status": "active", "plan": "1_year", "endsAt": "2027-01-31T00:00:00Z" }
// 404 if not found
```

**`POST /users/:id/plan`**: activate or extend a plan. It is called **only** after the middleware has verified a payment with Stripe.
```json
// request
{ "plan": "1_year", "startsAt": "2026-01-31T12:00:00Z", "endsAt": "2027-01-31T12:00:00Z",
  "subscriptionId": "<middleware uuid>", "paymentRef": "pi_3Q..." }
// 200
{ "id": "usr_123", "status": "active", "plan": "1_year", "startsAt": "...", "endsAt": "..." }
```
Repeating the call with the same `subscriptionId` must not extend the plan twice.

**`PATCH /users/:id/status`**: suspend, expire or reactivate.
```json
// request
{ "action": "suspend" | "expire" | "reactivate", "reason": "refund" }
// 200
{ "id": "usr_123", "status": "suspended" }
```

### 2.3 `GET /users?updated_since=` (new, required: replaces every webhook)

Every user created, changed or deleted at or after `updated_since`, **oldest change first**
(`updatedAt` ascending, then `id`), paginated. This is the only endpoint PlexAi needs to add for
the middleware to see PlexAi-side changes.

```
GET /users?updated_since=2026-01-31T11:58:00.000Z&limit=100
GET /users?updated_since=2026-01-31T11:58:00.000Z&limit=100&cursor=<nextCursor>
```
```json
// 200
{
  "data": [
    {
      "id": "usr_123",
      "email": "jane@example.com",
      "name": "Jane Doe",                       // nullable
      "phone": "+15145550000",                  // nullable
      "language": "fr",                         // en | fr, nullable
      "status": "active",                       // see 2.1
      "plan": "1_year",                         // 6_months | 1_year, nullable
      "planEndsAt": "2027-01-31T12:00:00Z",     // nullable
      "createdAt": "2026-01-31T12:00:00Z",
      "firstLoginAt": "2026-02-01T09:00:00Z",   // nullable
      "lastLoginAt": "2026-03-10T18:30:00Z",    // nullable
      "updatedAt": "2026-03-10T18:30:00Z",
      "deletedAt": null                         // set for a deleted user (soft delete), see open question 8
    }
  ],
  "nextCursor": "opaque-string-or-null"
}
```
- `updated_since` is inclusive (`updatedAt >= updated_since`), ISO-8601 with offset.
- `limit` up to 100. `nextCursor` is `null` on the last page.
- The response is validated strictly: a missing required field or a wrong type fails the poll (and
  raises an alert) instead of being guessed at. Unknown extra fields are ignored.
- Load: one request (or a few pages) every 5 minutes.

---

## 3. Other sources (for reference; no PlexAi action needed)

Both are polled by the scheduler service with the same cursor + overlap scheme as 1.1. Nothing is
pushed to the middleware, so there is no public endpoint and no signature to verify: the middleware
authenticates to each API with its own key.

### 3.1 GHL: form submissions, every minute
`GET /forms/submissions?locationId=&startAt=<day>&endAt=<day>&page=&limit=100` (GHL API v2, private
integration token). Cursor: `createdAt` of the newest submission stored. **ASSUMPTION: endpoint,
day filters and response shape to be verified once real GHL credentials are added.**

Each submission is mapped into the `form.submitted` event:

| Field | Taken from |
|---|---|
| `contactId` | the submission's `contactId` |
| `email`, `name`, `phone` | standard fields (`email`; `full_name` or `first_name` + `last_name`; `phone`) |
| `selectedPlan` | custom field `GHL_FORM_FIELD_PLAN` (default `selected_plan`); labels like "6 months" / "1 an" are normalised to `6_months` / `1_year` |
| `language` | custom field `GHL_FORM_FIELD_LANGUAGE` (default `language`), else `GHL_FORM_DEFAULT_LANGUAGE` |

Dedupe id: `ghl:submission:<submission id>`. A submission that can't be used (no email, unknown
plan, ...) is stored as a `form.invalid` event marked failed, so it shows on the dashboard, and
starts nothing. `GHL_FORM_IDS` limits polling to given forms. The selected plan is informational
only: a plan is activated only from a verified payment (CLAUDE.md rule 5).

### 3.2 Stripe: Events API, every minute
**Decision: Stripe is the payment provider.** `GET /v1/events?types[]=...&created[gte]=<cursor - 2 min>`
(secret key), all pages, applied oldest first. Cursor: `created` of the newest event stored. Stripe
keeps events for 30 days, so the poller can be down for a long time without losing payments.
Before activating anything, billing re-fetches the object from the Stripe API.

Safety net: the hourly reconcile job lists completed, paid Checkout Sessions of the last 48 h and
queues any that no event or subscription knows about.

| Stripe event | Normalized event |
|---|---|
| `checkout.session.completed` (with `payment_status = paid`) | `payment.succeeded` |
| `invoice.paid` (renewals, if plans are recurring) | `payment.succeeded` |
| `payment_intent.payment_failed`, `invoice.payment_failed` | `payment.failed` |
| `charge.refunded` | `refund.created` |

The plan comes from the Stripe **Price ID** (one Price per plan, mapped in config), never from form data. The Checkout Session carries `metadata.email` and `metadata.ghlContactId`.

How billing applies them (Phase 4):
- Each paid period is one `Subscription` row, keyed by the Checkout Session or Invoice id, so a re-delivered event never adds time twice. A payment made while a period is still running starts when it ends.
- `POST /users/:id/plan` is sent with `subscriptionId` = that row id (also the `Idempotency-Key`). For recurring plans, each renewal is a new `subscriptionId` whose `startsAt` is the previous `endsAt`.
- Both one-time and recurring plans work (open question 6): `invoice.paid` with `billing_reason = subscription_cycle` is a renewal; the subscription's first invoice is ignored because its Checkout Session already activated it.
- An hourly expiry check (scheduled by the scheduler service): when a period ends with no next one, billing calls `PATCH /users/:id/status {action: "expire"}`. A full refund calls `{action: "suspend"}`. Partial refunds and failed payments change no access (a failed payment only tags the GHL contact).

---

## 4. Staging environment (needed from PlexAi)

- [ ] Staging API base URL and staging API key
- [ ] `GET /users?updated_since=` available on staging (2.3)
- [ ] Test users whose fields can be changed on demand (log in, renew, expire, cancel, delete), to see each derived event
- [ ] OK to briefly point the middleware at a stopped or failing staging API to test retries and alerts (Phase 5)

## 5. Open questions

| # | Question | Owner |
|---|---|---|
| 1 | Can `GET /users?updated_since=` (2.3) be added, with this shape? It replaces the webhooks of PROPOSAL v1. | PlexAi |
| 2 | Can `GET /users?email=` be added? | PlexAi |
| 3 | Is `Idempotency-Key` supported? If not, is `409 user_exists` + id on `POST /users` guaranteed? | PlexAi |
| 4 | How does a GHL-created user get their password? | PlexAi |
| 5 | `user.inactive` thresholds (days)? Default 7 / 14 / 30. | PlexAi + Ciftron |
| 6 | Plans: one-time payments (6 months / 1 year) or recurring Stripe subscriptions? Changes renewal handling. | Ciftron |
| 7 | Rate limits on the PlexAi API? | PlexAi |
| 8 | **Deleted users must appear in `updated_since`** (soft delete with `deletedAt` set, `updatedAt` bumped). A hard delete would be invisible to polling. Is that possible? | PlexAi |
| 9 | Does every login update `lastLoginAt` and `updatedAt`? The inactivity check depends on it. | PlexAi |
