import { StripeClient } from '@plexai-mw/clients';
import { disconnectPrisma, getPrisma, prismaEventStatusStore, prismaOutboxStore } from '@plexai-mw/db';
import { createLogger } from '@plexai-mw/logger';
import { OutboxRelay, QueueClient } from '@plexai-mw/queue';
import { loadBillingConfig } from './config.js';
import { StripeProvider } from './providers/stripe.js';
import { BILLING_QUEUES, startBilling } from './worker.js';

// billing: verifies payments with Stripe and owns Subscription state. The only producer of
// plexai.activatePlan (CLAUDE.md rule 5). No HTTP server (rule 2).

async function main() {
  const config = loadBillingConfig();
  const logger = createLogger('billing', { level: config.LOG_LEVEL });
  const prisma = getPrisma();
  const queue = new QueueClient({
    redisUrl: config.REDIS_URL,
    logger,
    // Event status + failure alerts (Phase 5): failed after max retries -> notification.sendAlert.
    monitoring: {
      events: prismaEventStatusStore(prisma),
      alerts: { warnAfterAttempts: config.ALERT_WARN_AFTER_ATTEMPTS, throttleSeconds: config.ALERT_THROTTLE_SECONDS },
    },
  });
  await queue.start(BILLING_QUEUES);

  const stripe = new StripeProvider(
    new StripeClient({ secretKey: config.STRIPE_SECRET_KEY, baseUrl: config.STRIPE_API_BASE_URL }),
    { [config.STRIPE_PRICE_6_MONTHS]: '6_months', [config.STRIPE_PRICE_1_YEAR]: '1_year' },
  );
  // Jobs billing writes inside its transactions (activate plan, GHL state) are sent from the outbox.
  const relay = new OutboxRelay({ store: prismaOutboxStore(prisma), queue, logger });
  relay.start();
  await startBilling({ prisma, queue, stripe }, { concurrency: config.WORKER_CONCURRENCY });
  logger.info('billing started');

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
