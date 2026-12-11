import { z } from 'zod';
import { baseEnv, ghlEnv, loadConfig, monitoringEnv, plexaiEnv, stripeApiEnv } from '@plexai-mw/config';

const seconds = (def: number, min = 10) => z.coerce.number().int().min(min).max(86_400).default(def);

export const schedulerEnv = {
  ...baseEnv,
  ...monitoringEnv,
  ...ghlEnv,
  ...plexaiEnv,
  ...stripeApiEnv,
  /** How often each poller runs. */
  GHL_POLL_INTERVAL_SECONDS: seconds(60),
  STRIPE_POLL_INTERVAL_SECONDS: seconds(60),
  PLEXAI_POLL_INTERVAL_SECONDS: seconds(300),
  /**
   * Each run re-reads this much before its cursor, to catch items that showed up in the API late.
   * Items seen twice are dropped (Event.externalId is unique).
   */
  POLL_OVERLAP_SECONDS: seconds(120, 0),
  /** A poller with no cursor yet (first deploy) starts this far back. */
  POLL_INITIAL_LOOKBACK_HOURS: z.coerce.number().int().min(0).max(24 * 30).default(24),
  /** Only these GHL forms (comma-separated ids). Unset: every form of the location. */
  GHL_FORM_IDS: z.string().optional(),
  /** Keys of the form fields that hold the plan and the language (ASSUMPTION: set to the real keys). */
  GHL_FORM_FIELD_PLAN: z.string().min(1).default('selected_plan'),
  GHL_FORM_FIELD_LANGUAGE: z.string().min(1).default('language'),
  /** Language used when a submission has none. */
  GHL_FORM_DEFAULT_LANGUAGE: z.enum(['en', 'fr']).default('en'),
  /** Days without a login that produce a user.inactive event (comma-separated). */
  INACTIVITY_THRESHOLDS_DAYS: z
    .string()
    .default('7,14,30')
    .transform((v) => [...new Set(v.split(',').map((d) => Number(d.trim())))].sort((a, b) => a - b))
    .pipe(z.array(z.number().int().positive()).min(1)),
  /** Cron patterns (in SCHEDULE_TZ). */
  INACTIVITY_CHECK_CRON: z.string().min(1).default('0 6 * * *'),
  RECONCILE_CRON: z.string().min(1).default('15 * * * *'),
  EXPIRY_SWEEP_CRON: z.string().min(1).default('0 * * * *'),
  SCHEDULE_TZ: z.string().min(1).default('UTC'),
  /** Outbox rows unsent for longer than this raise an alert (reconcile). */
  OUTBOX_STUCK_SECONDS: seconds(300, 30),
};

export type SchedulerConfig = ReturnType<typeof loadSchedulerConfig>;

export function loadSchedulerConfig(env: Record<string, string | undefined> = process.env) {
  return loadConfig(schedulerEnv, env);
}
