import nodemailer from 'nodemailer';
import { createLogger } from '@plexai-mw/logger';
import { QueueClient } from '@plexai-mw/queue';
import { EmailChannel } from './channels/email.js';
import { SlackChannel } from './channels/slack.js';
import type { AlertChannel } from './channels/types.js';
import { loadNotificationConfig } from './config.js';
import { NOTIFICATION_QUEUES, startNotification } from './worker.js';

// notification: consumes notification.sendAlert and delivers to Slack / email. No HTTP server
// (rule 2). Its own queue client has no monitoring, so a failing alert never raises another one.

async function main() {
  const config = loadNotificationConfig();
  const logger = createLogger('notification', { level: config.LOG_LEVEL });
  const queue = new QueueClient({ connectionString: config.DATABASE_URL, logger });
  await queue.start(NOTIFICATION_QUEUES);

  const channels: AlertChannel[] = [];
  if (config.SLACK_ALERT_WEBHOOK_URL) channels.push(new SlackChannel(config.SLACK_ALERT_WEBHOOK_URL));
  if (config.ALERT_EMAIL && config.SMTP_URL) {
    const transport = nodemailer.createTransport(config.SMTP_URL);
    channels.push(new EmailChannel(transport, config.ALERT_EMAIL_FROM, config.ALERT_EMAIL, config.ALERT_EMAIL_MIN_SEVERITY));
  } else if (config.ALERT_EMAIL || config.SMTP_URL) {
    logger.warn('email alerts need both ALERT_EMAIL and SMTP_URL; email is off');
  }
  if (channels.length === 0) logger.warn('no alert channel configured (SLACK_ALERT_WEBHOOK_URL / ALERT_EMAIL + SMTP_URL): alerts are only logged');

  await startNotification({ queue, channels, context: { environment: config.ALERT_ENVIRONMENT } }, { concurrency: config.WORKER_CONCURRENCY });
  logger.info({ channels: channels.map((c) => c.name) }, 'notification started');

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'shutting down');
    try {
      await queue.stop();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
