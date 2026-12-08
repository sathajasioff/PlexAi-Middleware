import { z } from 'zod';
import { baseEnv, monitoringEnv, loadConfig, plexaiEnv } from '@plexai-mw/config';

export const plexaiSyncEnv = {
  ...baseEnv,
  ...monitoringEnv,
  ...plexaiEnv,
  /** Jobs processed in parallel per queue by this process. */
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(5),
};

export type PlexaiSyncConfig = ReturnType<typeof loadPlexaiSyncConfig>;

export function loadPlexaiSyncConfig(env: Record<string, string | undefined> = process.env) {
  return loadConfig(plexaiSyncEnv, env);
}
