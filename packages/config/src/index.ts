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
};

/** For services with an HTTP listener (gateway, admin-api, optional worker health endpoint). */
export const httpEnv = {
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  HOST: z.string().default('0.0.0.0'),
};

/** Secrets used to verify incoming webhooks (gateway). */
export const webhookSecretsEnv = {
  GHL_WEBHOOK_SECRET: nonEmpty,
  PLEXAI_WEBHOOK_SECRET: nonEmpty,
  /** Optional: without it, /webhooks/payments answers 503 (not configured). */
  STRIPE_WEBHOOK_SECRET: nonEmpty.optional(),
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

export const stripeEnv = {
  STRIPE_SECRET_KEY: nonEmpty,
  /** Override only for tests / mocks. */
  STRIPE_API_BASE_URL: z.url().default('https://api.stripe.com/v1'),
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

export const alertsEnv = {
  SLACK_ALERT_WEBHOOK_URL: z.url().optional(),
  ALERT_EMAIL: z.email().optional(),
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
