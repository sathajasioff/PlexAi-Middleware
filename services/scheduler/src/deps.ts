import type { GhlClient, PlexaiClient, StripeClient } from '@plexai-mw/clients';
import type { Language } from '@plexai-mw/contracts';
import type { PrismaClient } from '@plexai-mw/db';
import type { QueueClient } from '@plexai-mw/queue';
import type { SchedulerConfig } from './config.js';

export interface SchedulerSettings {
  overlapSeconds: number;
  initialLookbackHours: number;
  /** Seconds between runs, per poller (used to tell a stale poller). */
  intervals: { ghl: number; stripe: number; plexai: number };
  ghlForm: { formIds: string[]; planField: string; languageField: string; defaultLanguage: Language };
  inactivityThresholds: number[];
  outboxStuckSeconds: number;
  /** A new, unlinked PlexAi user younger than this is re-checked on a later run (see applyUser). */
  registrationGraceSeconds: number;
}

export interface SchedulerDeps {
  prisma: PrismaClient;
  queue: QueueClient;
  ghl: Pick<GhlClient, 'listFormSubmissions'>;
  stripe: Pick<StripeClient, 'listEventsSince' | 'listCompletedCheckoutSessionsSince'>;
  plexai: Pick<PlexaiClient, 'listUsersUpdatedSince'>;
  settings: SchedulerSettings;
  /** Injectable clock (tests). */
  now?: () => Date;
}

export function settingsFrom(config: SchedulerConfig): SchedulerSettings {
  return {
    overlapSeconds: config.POLL_OVERLAP_SECONDS,
    initialLookbackHours: config.POLL_INITIAL_LOOKBACK_HOURS,
    intervals: { ghl: config.GHL_POLL_INTERVAL_SECONDS, stripe: config.STRIPE_POLL_INTERVAL_SECONDS, plexai: config.PLEXAI_POLL_INTERVAL_SECONDS },
    ghlForm: {
      formIds: (config.GHL_FORM_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
      planField: config.GHL_FORM_FIELD_PLAN,
      languageField: config.GHL_FORM_FIELD_LANGUAGE,
      defaultLanguage: config.GHL_FORM_DEFAULT_LANGUAGE,
    },
    inactivityThresholds: config.INACTIVITY_THRESHOLDS_DAYS,
    outboxStuckSeconds: config.OUTBOX_STUCK_SECONDS,
    registrationGraceSeconds: 60,
  };
}
