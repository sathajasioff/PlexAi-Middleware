import { QUEUES, type QueueClient, type QueueDef, type SubscribeOptions } from '@plexai-mw/queue';
import { sendAlert, type SendAlertDeps } from './jobs/sendAlert.js';

export const NOTIFICATION_QUEUES: QueueDef[] = [QUEUES.notificationSendAlert];

export async function startNotification(
  deps: SendAlertDeps & { queue: QueueClient },
  options: SubscribeOptions = {},
) {
  await deps.queue.subscribe(QUEUES.notificationSendAlert, (data, ctx) => sendAlert(deps, data, ctx), options);
}
