import { z } from 'zod';
import { adminEnv, baseEnv, loadConfig } from '@plexai-mw/config';

export const adminApiEnv = {
  ...baseEnv,
  ...adminEnv,
  /**
   * Listen port. ADMIN_API_PORT wins over PORT so a local .env can set it without affecting other
   * tools that read PORT; on Railway leave it unset and the platform's PORT is used.
   */
  ADMIN_API_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  PORT: z.coerce.number().int().min(1).max(65535).default(4100),
  HOST: z.string().default('0.0.0.0'),
  /** Comma-separated origins allowed to call the API from a browser (the dashboard's URL). */
  DASHBOARD_ORIGIN: z.string().min(1).default('http://localhost:5173'),
  /** Session length; admins sign in again after this. */
  ADMIN_SESSION_HOURS: z.coerce.number().int().min(1).max(168).default(12),
  /** Requests per minute per IP on /api/auth/login (password guessing guard). */
  LOGIN_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(10),
};

export type AdminApiConfig = ReturnType<typeof loadAdminApiConfig>;

export function loadAdminApiConfig(env: Record<string, string | undefined> = process.env) {
  const config = loadConfig(adminApiEnv, env);
  return Object.freeze({
    ...config,
    listenPort: config.ADMIN_API_PORT ?? config.PORT,
    allowedOrigins: config.DASHBOARD_ORIGIN.split(',').map((o) => o.trim()).filter(Boolean),
  });
}
