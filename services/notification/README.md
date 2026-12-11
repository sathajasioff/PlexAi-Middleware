# notification

Worker. Consumes `notification.sendAlert` and delivers each alert to Slack and/or email. No HTTP server.

Alerts are published by the other workers' queue monitoring (`@plexai-mw/queue`, `monitoring` option) and by the scheduler's hourly reconcile:

| Severity | When | Slack | Email |
|---|---|---|---|
| warning | a job's 3rd attempt failed, still retrying (`ALERT_WARN_AFTER_ATTEMPTS`) | yes | if `ALERT_EMAIL_MIN_SEVERITY=warning` |
| critical | a job failed after all retries, or at once when retrying can't help (4xx, conflicts) — its Event is `failed` | yes | yes |
| info | a job that warned later succeeded (recovery) | yes | if `ALERT_EMAIL_MIN_SEVERITY=info` |

At most one alert per kind and queue per `ALERT_THROTTLE_SECONDS` (default 600), set on the workers.

## Config

| Variable | |
|---|---|
| `SLACK_ALERT_WEBHOOK_URL` | Slack incoming webhook. Secret, never logged. |
| `ALERT_EMAIL` + `SMTP_URL` | Recipient and `smtp(s)://user:pass@host:port`. Email is on only when both are set. |
| `ALERT_EMAIL_FROM` | Sender. Default `PlexAi Middleware <alerts@localhost>`. |
| `ALERT_EMAIL_MIN_SEVERITY` | `info` / `warning` / `critical` (default). |
| `REDIS_URL`, `DATABASE_URL` | Queue and database. |
| `ALERT_ENVIRONMENT` | Label shown in every alert, e.g. `staging` / `production`. |

With no channel configured, alerts are only logged (local dev).

## Delivery

An alert counts as delivered when at least one channel accepted it (retrying would re-send to the channels that worked; a broken channel is logged). If every channel fails the job retries (3 times, 5 s). This queue is not monitored, so a failing alert never raises another alert. Alert text never contains personal data: errors are redacted before they are published, and Slack mentions in the text are escaped.
