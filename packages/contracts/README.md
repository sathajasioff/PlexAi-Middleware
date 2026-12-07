# @plexai-mw/contracts

zod schemas shared by all services.

- `PlexaiEventSchema`, `GhlEventSchema`, `PaymentEventSchema`: every event in `docs/EVENTS.md` (discriminated on `type`)
- `JobSchemas`: payload of every pg-boss job, keyed by queue name
- Shared: `PlanSchema` (`6_months` | `1_year`), `LanguageSchema` (`en` | `fr`), `EmailSchema` (trimmed, lower-cased)

Shapes not yet confirmed with PlexAi / GHL / payment provider are marked `// ASSUMPTION:` in the source.
