import { z } from 'zod';
import { baseEnv, httpEnv, loadConfig, webhookSecretsEnv } from '@plexai-mw/config';

export const gatewayEnv = {
  ...baseEnv,
  ...httpEnv,
  ...webhookSecretsEnv,
  /** Requests per minute per client IP across all webhook routes. /health is exempt. */
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(600),
};

export type GatewayConfig = ReturnType<typeof loadGatewayConfig>;

export function loadGatewayConfig(env: Record<string, string | undefined> = process.env) {
  return loadConfig(gatewayEnv, env);
}
