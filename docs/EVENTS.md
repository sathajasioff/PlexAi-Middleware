# Event catalog (draft)

Shared schemas live in `packages/contracts`. This file is the human-readable version to agree with the PlexAi developers.

## Incoming (from PlexAi → gateway `/webhooks/plexai`)

| Event | Key fields |
|---|---|
| `user.registered` | userId, email, name, phone, language |
| `user.first_login` | userId, at |
| `user.inactive` | userId, days |
| `plan.renewed` | userId, plan, endsAt |
| `plan.expired` | userId, plan |
| `plan.cancelled` | userId, reason |

## Incoming (from GHL → gateway `/webhooks/ghl`)

| Event | Key fields |
|---|---|
| `form.submitted` | contactId, email, name, phone, selectedPlan, language |

## Incoming (from payments → gateway `/webhooks/payments`)

| Event | Key fields |
|---|---|
| `payment.succeeded` | providerRef, email, plan, amount, currency |
| `payment.failed` | providerRef, email, reason |
| `refund.created` | providerRef, amount |

## Outgoing calls to PlexAi API (needed from developers)

| Endpoint | Purpose |
|---|---|
| `POST /users` | create user (pending_payment) |
| `POST /users/:id/plan` | activate / extend plan |
| `PATCH /users/:id/status` | suspend / expire / reactivate |

All PlexAi webhooks must include an HMAC signature header signed with `PLEXAI_WEBHOOK_SECRET`.
