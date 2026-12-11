import { GhlClient, PlexaiClient, StripeClient } from '@plexai-mw/clients';
import { disconnectPrisma, getPrisma, prismaOutboxStore } from '@plexai-mw/db';
import { createLogger } from '@plexai-mw/logger';
import { OutboxRelay, QueueClient } from '@plexai-mw/queue';
import { loadSchedulerConfig } from './config.js';
import { settingsFrom } from './deps.js';
import { registerSchedules, SCHEDULER_SERVICE_QUEUES, startScheduler } from './worker.js';

// scheduler: replaces incoming webhooks. Registers the repeatable jobs (BullMQ job schedulers) and
// runs the pollers that fetch changes from GHL, Stripe and PlexAi into Events + jobs, plus the
// daily inactivity check and the hourly reconcile. Relays the outbox. No HTTP server (rule 2).

async function main() {
  const config = loadSchedulerConfig();
  const logger = createLogger('scheduler', { level: config.LOG_LEVEL });
  const prisma = getPrisma();
  const queue = new QueueClient({
    redisUrl: config.REDIS_URL,
    logger,
    // No Event status (poll jobs have no Event); a poller that keeps failing raises an alert.
    monitoring: { alerts: { warnAfterAttempts: config.ALERT_WARN_AFTER_ATTEMPTS, throttleSeconds: config.ALERT_THROTTLE_SECONDS } },
  });
  await queue.start(SCHEDULER_SERVICE_QUEUES);

  const relay = new OutboxRelay({ store: prismaOutboxStore(prisma), queue, logger });
  relay.start();

  const deps = {
    prisma,
    queue,
    ghl: new GhlClient({ baseUrl: config.GHL_API_BASE_URL, locationId: config.GHL_LOCATION_ID, token: () => config.GHL_PRIVATE_INTEGRATION_TOKEN }),
    stripe: new StripeClient({ secretKey: config.STRIPE_SECRET_KEY, baseUrl: config.STRIPE_API_BASE_URL }),
    plexai: new PlexaiClient({ baseUrl: config.PLEXAI_API_BASE_URL, apiKey: config.PLEXAI_API_KEY }),
    settings: settingsFrom(config),
  };
  await startScheduler(deps);
  await registerSchedules(deps, config);
  logger.info(
    {
      pollSeconds: { ghl: config.GHL_POLL_INTERVAL_SECONDS, stripe: config.STRIPE_POLL_INTERVAL_SECONDS, plexai: config.PLEXAI_POLL_INTERVAL_SECONDS },
      expiry: config.EXPIRY_SWEEP_CRON,
      inactivity: config.INACTIVITY_CHECK_CRON,
      reconcile: config.RECONCILE_CRON,
    },
    'scheduler started',
  );

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'shutting down');
    try {
      await relay.stop();
      await queue.stop();
      await disconnectPrisma();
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
