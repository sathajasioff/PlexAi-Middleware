/**
 * Where a worker records what happened to the Event behind a job. Implemented by
 * `prismaEventStatusStore` in `@plexai-mw/db`; defined here so this package does not depend on it.
 *
 * One Event can fan out into several jobs (e.g. createUser -> applyTags + updatePipeline), so:
 * - `failed` is sticky: once a job for an Event fails for good, later successes do not hide it
 * - `done` means the last job that ran for it succeeded
 */
export interface EventStatusStore {
  /** An attempt starts: pending/done -> processing, attempts + 1. */
  markProcessing(eventId: string): Promise<void>;
  /** The job succeeded: processing -> done. */
  markDone(eventId: string): Promise<void>;
  /** An attempt failed: store the (already redacted) error; `final` also sets status failed. */
  recordFailure(eventId: string, error: string, final: boolean): Promise<void>;
}

export interface AlertOptions {
  /** Warn when a job's Nth attempt fails (it is still retrying). Default 3. */
  warnAfterAttempts?: number;
  /** At most one alert of a kind (failing / failed / recovered) per queue in this window. Default 600. */
  throttleSeconds?: number;
}

export interface MonitoringOptions {
  /** Keep `Event.status` / `attempts` / `lastError` up to date. */
  events?: EventStatusStore;
  /** Publish `notification.sendAlert` jobs for failures and recoveries. */
  alerts?: AlertOptions;
}

export const DEFAULT_WARN_AFTER_ATTEMPTS = 3;
export const DEFAULT_ALERT_THROTTLE_SECONDS = 600;
