import type { Alert, AlertChannel, AlertContext, Severity } from './types.js';
import { SEVERITY_LABEL } from './types.js';

/** The part of a nodemailer transport we use (kept small so tests can fake it). */
export interface MailTransport {
  sendMail(mail: { from: string; to: string; subject: string; text: string }): Promise<unknown>;
}

export function formatEmail(alert: Alert, context: AlertContext): { subject: string; text: string } {
  const env = context.environment ? ` ${context.environment}` : '';
  const subject = `[PlexAi Middleware${env}] ${SEVERITY_LABEL[alert.severity]}: ${alert.title}`.replace(/[\r\n]+/g, ' ');
  const text = [alert.message, '', alert.eventId ? `Event: ${alert.eventId}` : undefined, `Severity: ${alert.severity}`]
    .filter((l) => l !== undefined)
    .join('\n');
  return { subject, text };
}

/** Emails alerts at or above `minSeverity` (default critical). */
export class EmailChannel implements AlertChannel {
  readonly name = 'email';

  constructor(
    private readonly transport: MailTransport,
    private readonly from: string,
    private readonly to: string,
    readonly minSeverity: Severity = 'critical',
  ) {}

  async send(alert: Alert, context: AlertContext): Promise<void> {
    await this.transport.sendMail({ from: this.from, to: this.to, ...formatEmail(alert, context) });
  }
}
