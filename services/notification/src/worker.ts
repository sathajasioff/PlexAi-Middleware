import { QUEUES, type QueueClient, type QueueDef } from '@plexai-mw/queue';
import { sendAlert, type SendAlertDeps } from './jobs/sendAlert.js';

export const NOTIFICATION_QUEUES: QueueDef[] = [QUEUES.notificationSendAlert];

export async function startNotification(
  deps: SendAlertDeps & { queue: QueueClient },
  options: { concurrency?: number; pollingIntervalSeconds?: number } = {},
) {
  await deps.queue.subscribe(QUEUES.notificationSendAlert, (data, ctx) => sendAlert(deps, data, ctx), options);
}
