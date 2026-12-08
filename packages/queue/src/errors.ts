/**
 * Throw from a job when retrying cannot help (bad data, a conflict a human must resolve). The job
 * stops at once instead of using up its retries, its Event is marked `failed` and an alert is sent.
 */
export class PermanentJobError extends Error {
  readonly retryable = false;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'PermanentJobError';
  }
}

/**
 * True when an error says retrying is pointless. Duck-typed on `retryable === false`, so errors
 * from other packages opt in without this package depending on them: `ApiError` for 4xx answers
 * (other than 408/429), `ContactConflictError`, `PaymentMappingError`, `InvalidJobPayloadError`.
 */
export function isPermanentError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { retryable?: unknown }).retryable === false;
}

const EMAIL = /[\w.!#$%&'*+/=?^`{|}~-]+@[\w-]+(\.[\w-]+)+/g;
const MAX_LENGTH = 500;

/**
 * One-line description of an error that is safe to store on the Event and send to Slack/email:
 * no stack, no response body, email addresses redacted, query strings dropped, length capped.
 */
export function describeError(err: unknown): string {
  const raw =
    err instanceof Error ? `${err.name}: ${err.message}` : typeof err === 'string' ? err : 'Unknown error';
  const safe = raw
    .replace(/\?\S*/g, '')
    .replace(EMAIL, '[email]')
    .replace(/\s+/g, ' ')
    .trim();
  return safe.length > MAX_LENGTH ? `${safe.slice(0, MAX_LENGTH - 1)}…` : safe;
}
