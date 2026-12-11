import { z } from 'zod';

// Env vars are grouped into fragments. Each service composes only the fragments it needs, so a
// worker never fails to boot because of a secret it does not use:
//
//   const config = loadConfig({ ...baseEnv, ...ghlEnv });
//
// Empty values (`FOO=` in .env) count as "not set".

const nonEmpty = z.string().min(1);

export const baseEnv = {
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z
    .string()
    .regex(/^postgres(ql)?:\/\//, 'must be a postgres:// or postgresql:// connection string'),
  /** Redis for the BullMQ queues and repeatable jobs. A secret when it holds a password: never logged. */
  REDIS_URL: z.string().regex(/^rediss?:\/\//, 'must be a redis:// or rediss:// URL'),
};

/** For services with an HTTP listener (admin-api, optional worker health endpoint). */
export const httpEnv = {
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  HOST: z.string().default('0.0.0.0'),
};

export const ghlEnv = {
  GHL_API_BASE_URL: z.url().default('https://services.leadconnectorhq.com'),
  GHL_LOCATION_ID: nonEmpty,
  GHL_PRIVATE_INTEGRATION_TOKEN: nonEmpty,
};

export const plexaiEnv = {
  PLEXAI_API_BASE_URL: z.url(),
  PLEXAI_API_KEY: nonEmpty,
};

/** Stripe API access (scheduler's Stripe poller, billing). */
export const stripeApiEnv = {
  STRIPE_SECRET_KEY: nonEmpty,
  /** Override only for tests / mocks. */
  STRIPE_API_BASE_URL: z.url().default('https://api.stripe.com/v1'),
};

export const stripeEnv = {
  ...stripeApiEnv,
  /** One Stripe Price per plan: the plan is read from the paid Price, never from form data. */
  STRIPE_PRICE_6_MONTHS: nonEmpty,
  STRIPE_PRICE_1_YEAR: nonEmpty,
};

/** AES-256-GCM key for stored credentials: 32 random bytes, base64-encoded. */
export const encryptionEnv = {
  ENCRYPTION_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64-encoded'),
};

export const adminEnv = {
  ADMIN_JWT_SECRET: z.string().min(32, 'must be at least 32 characters'),
};

/** Alert channels (notification service). Each channel is optional; with none, alerts are only logged. */
export const alertsEnv = {
  /** Slack incoming-webhook URL. A secret: never logged. Receives every alert. */
  SLACK_ALERT_WEBHOOK_URL: z.url().optional(),
  /** Where alert emails go. Email is sent only when ALERT_EMAIL and SMTP_URL are both set. */
  ALERT_EMAIL: z.email().optional(),
  /** smtp(s)://user:pass@host:port. A secret: never logged. */
  SMTP_URL: z.string().regex(/^smtps?:\/\//, 'must be an smtp:// or smtps:// URL').optional(),
  ALERT_EMAIL_FROM: z.string().min(1).default('PlexAi Middleware <alerts@localhost>'),
  /** Lowest severity that is emailed (Slack gets all). Default critical, to keep inboxes quiet. */
  ALERT_EMAIL_MIN_SEVERITY: z.enum(['info', 'warning', 'critical']).default('critical'),
};

/** Failure monitoring in the workers (see QueueClient `monitoring`). */
export const monitoringEnv = {
  /** Send a warning when a job's Nth attempt fails while it is still retrying. */
  ALERT_WARN_AFTER_ATTEMPTS: z.coerce.number().int().min(1).max(50).default(3),
  /** At most one alert of a kind per queue in this many seconds. */
  ALERT_THROTTLE_SECONDS: z.coerce.number().int().min(1).max(86_400).default(600),
};

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Invalid environment configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

/**
 * Validate env vars against the given fragments and return a typed, frozen config.
 * Throws `ConfigError` listing every problem. Error messages name the variable but never
 * include its value, so they are safe to log.
 */
export function loadConfig<S extends z.ZodRawShape>(
  shape: S,
  env: Record<string, string | undefined> = process.env,
): Readonly<z.output<z.ZodObject<S>>> {
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && v !== '') cleaned[k] = v;
  }

  const result = z.object(shape).safeParse(cleaned);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => {
      const key = issue.path.join('.') || '(root)';
      const missing = issue.code === 'invalid_type' && cleaned[key] === undefined;
      return missing ? `${key}: is required` : `${key}: ${issue.message}`;
    });
    throw new ConfigError(problems);
  }
  return Object.freeze(result.data);
}
