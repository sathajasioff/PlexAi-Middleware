import type { JobContext } from '@plexai-mw/queue';
import { describeError } from '@plexai-mw/queue';
import { atLeast, type Alert, type AlertChannel, type AlertContext } from '../channels/types.js';

export interface SendAlertDeps {
  channels: AlertChannel[];
  context: AlertContext;
}

/**
 * Deliver one alert to every channel that takes its severity. Delivered if at least one channel
 * accepted it: retrying would re-send to the channels that already worked, so a broken channel is
 * only logged. If every channel failed the job throws and pg-boss retries it.
 * With no channel configured the alert is just logged (local dev).
 */
export async function sendAlert(deps: SendAlertDeps, alert: Alert, ctx: JobContext): Promise<void> {
  const targets = deps.channels.filter((c) => atLeast(alert.severity, c.minSeverity));
  const logged = { severity: alert.severity, title: alert.title, eventId: alert.eventId };
  if (targets.length === 0) {
    ctx.log[alert.severity === 'info' ? 'info' : 'warn']({ ...logged, message: alert.message }, 'alert (no channel configured for this severity)');
    return;
  }

  const results = await Promise.allSettled(targets.map((c) => c.send(alert, deps.context, ctx.signal)));
  const failed = results.flatMap((r, i) => (r.status === 'rejected' ? [{ channel: targets[i]!.name, error: describeError(r.reason) }] : []));
  const sent = targets.filter((_, i) => results[i]!.status === 'fulfilled').map((c) => c.name);

  if (sent.length === 0) throw new Error(`alert not delivered: ${failed.map((f) => `${f.channel}: ${f.error}`).join('; ')}`);
  if (failed.length > 0) ctx.log.error({ ...logged, sent, failed }, 'alert delivered to some channels only');
  else ctx.log.info({ ...logged, sent }, 'alert sent');
}
