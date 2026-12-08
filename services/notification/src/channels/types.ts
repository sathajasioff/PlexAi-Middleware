import type { JobData } from '@plexai-mw/contracts';

export type Alert = JobData<'notification.sendAlert'>;
export type Severity = Alert['severity'];

const RANK: Record<Severity, number> = { info: 0, warning: 1, critical: 2 };
export const atLeast = (severity: Severity, min: Severity) => RANK[severity] >= RANK[min];

/** Context added to every alert by the notification service. */
export interface AlertContext {
  environment?: string;
}

export interface AlertChannel {
  /** For logs: "slack" / "email". Never the URL or address. */
  readonly name: string;
  /** Lowest severity this channel receives. */
  readonly minSeverity: Severity;
  send(alert: Alert, context: AlertContext, signal?: AbortSignal): Promise<void>;
}

export const SEVERITY_LABEL: Record<Severity, string> = { info: 'INFO', warning: 'WARNING', critical: 'CRITICAL' };
