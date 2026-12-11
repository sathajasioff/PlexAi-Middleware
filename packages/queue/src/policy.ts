import type { z } from 'zod';

/** Retry/timeout/retention settings applied to every job published to a queue (BullMQ job options). */
export interface RetryPolicy {
  /** Retries after the first attempt. A job runs at most `retryLimit + 1` times. */
  retryLimit: number;
  /** Base delay between retries, in seconds. */
  retryDelay: number;
  /** Exponential backoff (with jitter) on top of `retryDelay`. */
  retryBackoff: boolean;
  /** Upper bound on the delay between retries, in seconds. Only applies when `retryBackoff` is on. */
  retryDelayMax: number;
  /** How long one attempt may run before it is aborted, treated as failed and retried. */
  expireInSeconds: number;
  /**
   * How long finished jobs (completed and failed) are kept. Failed jobs can be retried from the
   * dashboard for this long.
   */
  deleteAfterSeconds: number;
}

/**
 * Default: 5 retries, 10s -> 20s -> 40s -> ... capped at 10 min. Survives a few minutes of an
 * external API being down. A job that still fails is left in BullMQ's `failed` set, and (when
 * the worker runs with monitoring) its `Event` is marked `failed` and an alert is sent.
 */
export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  retryLimit: 5,
  retryDelay: 10,
  retryBackoff: true,
  retryDelayMax: 600,
  expireInSeconds: 300,
  deleteAfterSeconds: 30 * 24 * 3600,
};

export interface QueueDef<S extends z.ZodType = z.ZodType> {
  readonly name: string;
  readonly schema: S;
  readonly policy: RetryPolicy;
  /**
   * Whether jobs on this queue update their `Event` status and raise alerts when they fail.
   * Off for the alert queue itself: an alert about a failing alert would loop.
   */
  readonly monitored: boolean;
}

export function defineQueue<S extends z.ZodType>(
  name: string,
  schema: S,
  policy: Partial<RetryPolicy> = {},
  options: { monitored?: boolean } = {},
): QueueDef<S> {
  return Object.freeze({ name, schema, policy: { ...DEFAULT_RETRY_POLICY, ...policy }, monitored: options.monitored ?? true });
}
