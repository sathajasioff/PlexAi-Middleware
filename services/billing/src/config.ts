import { z } from 'zod';
import { baseEnv, monitoringEnv, loadConfig, stripeEnv } from '@plexai-mw/config';

export const billingEnv = {
  ...baseEnv,
  ...monitoringEnv,
  ...stripeEnv,
  /** How often to look for periods past their end date (pg-boss cron, UTC). */
  EXPIRY_SWEEP_CRON: z.string().min(1).default('*/15 * * * *'),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(2),
};

export type BillingConfig = ReturnType<typeof loadBillingConfig>;

export function loadBillingConfig(env: Record<string, string | undefined> = process.env) {
  return loadConfig(billingEnv, env);
}
