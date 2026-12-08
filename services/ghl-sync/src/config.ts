import { z } from 'zod';
import { baseEnv, monitoringEnv, ghlEnv, loadConfig } from '@plexai-mw/config';

export const ghlSyncEnv = {
  ...baseEnv,
  ...monitoringEnv,
  ...ghlEnv,
  /** Pipeline used by `ghl.updatePipeline`. Unset: pipeline jobs are skipped with a warning. */
  GHL_PIPELINE_ID: z.string().min(1).optional(),
  /**
   * Requests allowed per 10 s by this process. GHL allows 100 per 10 s per location; the default
   * leaves headroom. With several replicas, divide the budget between them.
   */
  GHL_RATE_LIMIT_PER_10S: z.coerce.number().int().min(1).max(100).default(80),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(5),
};

export type GhlSyncConfig = ReturnType<typeof loadGhlSyncConfig>;

export function loadGhlSyncConfig(env: Record<string, string | undefined> = process.env) {
  return loadConfig(ghlSyncEnv, env);
}
