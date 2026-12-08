import { z } from 'zod';
import { alertsEnv, baseEnv, loadConfig } from '@plexai-mw/config';

export const notificationEnv = {
  ...baseEnv,
  ...alertsEnv,
  /** Shown in every alert so staging and production alerts can't be confused. */
  ALERT_ENVIRONMENT: z.string().min(1).optional(),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(20).default(2),
};

export type NotificationConfig = ReturnType<typeof loadNotificationConfig>;

export function loadNotificationConfig(env: Record<string, string | undefined> = process.env) {
  return loadConfig(notificationEnv, env);
}
