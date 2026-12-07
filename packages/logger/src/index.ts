import { AsyncLocalStorage } from 'node:async_hooks';
import pino, { type DestinationStream, type Logger, type LoggerOptions } from 'pino';

export type { Logger } from 'pino';

/** Fields attached to every log line written inside `withLogContext`. */
export interface LogContext {
  eventId?: string;
  jobId?: string;
  queue?: string;
  attempt?: number;
  [key: string]: unknown;
}

const storage = new AsyncLocalStorage<LogContext>();

/**
 * Run `fn` with extra fields (typically `eventId`) added to every log line written inside it,
 * including from async code it awaits. Nested contexts merge with the outer one.
 */
export function withLogContext<T>(context: LogContext, fn: () => T): T {
  return storage.run({ ...storage.getStore(), ...context }, fn);
}

export function getLogContext(): LogContext {
  return storage.getStore() ?? {};
}

/** Paths whose values are replaced with "[REDACTED]". Never log secrets (CLAUDE.md rule 6). */
export const REDACT_PATHS = [
  'password',
  'passwordHash',
  'token',
  'secret',
  'apiKey',
  'authorization',
  'encryptedSecret',
  '*.password',
  '*.passwordHash',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.secret',
  '*.apiKey',
  '*.authorization',
  '*.encryptedSecret',
  'headers.authorization',
  'headers.cookie',
  'headers["x-api-key"]',
  '*.headers.authorization',
  '*.headers.cookie',
  '*.headers["x-api-key"]',
];

export interface CreateLoggerOptions {
  level?: LoggerOptions['level'];
  /** Override the output stream (used by tests). Defaults to stdout. */
  destination?: DestinationStream;
}

/** Create the root logger for a service. Output is JSON lines with `service` on every line. */
export function createLogger(service: string, options: CreateLoggerOptions = {}): Logger {
  const opts: LoggerOptions = {
    level: options.level ?? process.env.LOG_LEVEL ?? 'info',
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    mixin: () => getLogContext(),
    formatters: { level: (label) => ({ level: label }) },
  };
  return options.destination ? pino(opts, options.destination) : pino(opts);
}

/** Child logger bound to one event, for code that does not run inside `withLogContext`. */
export function forEvent(logger: Logger, eventId: string): Logger {
  return logger.child({ eventId });
}
