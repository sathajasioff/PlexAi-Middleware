import { disconnectPrisma, getPrisma } from '@plexai-mw/db';
import { createLogger } from '@plexai-mw/logger';
import { QUEUES, QueueClient } from '@plexai-mw/queue';
import { loadGatewayConfig } from './config.js';
import { buildServer } from './server.js';

// Gateway: the only public entry point for webhooks. verify -> store -> enqueue -> 200 (rule 3).

/** Queues the gateway publishes to. Created/updated at startup (required for transactional publish). */
const PUBLISHES_TO = [QUEUES.ghlHandlePlexaiEvent, QUEUES.plexaiCreateUser, QUEUES.billingVerifyPayment];

async function main() {
  const config = loadGatewayConfig();
  const logger = createLogger('gateway', { level: config.LOG_LEVEL });
  const prisma = getPrisma();
  const queue = new QueueClient({ connectionString: config.DATABASE_URL, logger });
  await queue.start(PUBLISHES_TO);

  if (!config.STRIPE_WEBHOOK_SECRET) logger.warn('STRIPE_WEBHOOK_SECRET not set: /webhooks/payments will answer 503');

  const app = await buildServer({ config, prisma, queue, logger });
  await app.listen({ port: config.PORT, host: config.HOST });

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'shutting down');
    try {
      await app.close(); // stop accepting requests, finish in-flight ones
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
  // ConfigError messages list variable names only, never values.
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
