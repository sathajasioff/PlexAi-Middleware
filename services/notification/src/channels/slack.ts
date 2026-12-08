import type { Alert, AlertChannel, AlertContext, Severity } from './types.js';
import { SEVERITY_LABEL } from './types.js';

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

const ICON: Record<Severity, string> = { info: ':white_check_mark:', warning: ':warning:', critical: ':rotating_light:' };

/** Slack escapes only these three; it also stops `<!channel>`-style mentions coming from error text. */
const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function formatSlack(alert: Alert, context: AlertContext): { text: string } {
  const env = context.environment ? ` (${escape(context.environment)})` : '';
  const lines = [
    `${ICON[alert.severity]} *[${SEVERITY_LABEL[alert.severity]}]${env} ${escape(alert.title)}*`,
    escape(alert.message),
  ];
  if (alert.eventId) lines.push(`Event: \`${alert.eventId}\``);
  return { text: lines.join('\n') };
}

export class SlackError extends Error {
  constructor(readonly status: number, readonly retryable: boolean) {
    // The webhook URL is a secret: never put it in the message.
    super(`Slack webhook answered ${status || 'network error'}`);
    this.name = 'SlackError';
  }
}

/** Posts to a Slack incoming webhook. Receives every severity. */
export class SlackChannel implements AlertChannel {
  readonly name = 'slack';
  readonly minSeverity: Severity = 'info';
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(private readonly webhookUrl: string, options: { fetch?: FetchLike; timeoutMs?: number } = {}) {
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  async send(alert: Alert, context: AlertContext, signal?: AbortSignal): Promise<void> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(this.webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(formatSlack(alert, context)),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch {
      throw new SlackError(0, true);
    }
    await res.body?.cancel().catch(() => undefined);
    if (!res.ok) throw new SlackError(res.status, res.status === 429 || res.status >= 500);
  }
}
