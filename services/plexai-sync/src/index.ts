import { PlexaiClient } from '@plexai-mw/clients';
import { disconnectPrisma, getPrisma, prismaEventStatusStore, prismaOutboxStore } from '@plexai-mw/db';
import { createLogger } from '@plexai-mw/logger';
import { OutboxRelay, QueueClient } from '@plexai-mw/queue';
import { loadPlexaiSyncConfig } from './config.js';
import { PLEXAI_SYNC_QUEUES, startPlexaiSync } from './worker.js';

// plexai-sync: consumes plexai.* jobs and calls the PlexAi API. No HTTP server (rule 2).

async function main() {
  const config = loadPlexaiSyncConfig();
  const logger = createLogger('plexai-sync', { level: config.LOG_LEVEL });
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
  await queue.start(PLEXAI_SYNC_QUEUES);

  const plexai = new PlexaiClient({ baseUrl: config.PLEXAI_API_BASE_URL, apiKey: config.PLEXAI_API_KEY });
  // The GHL follow-up jobs createUser writes with the contact link are sent from the outbox.
  const relay = new OutboxRelay({ store: prismaOutboxStore(prisma), queue, logger });
  relay.start();
  await startPlexaiSync({ prisma, queue, plexai }, { concurrency: config.WORKER_CONCURRENCY });
  logger.info({ concurrency: config.WORKER_CONCURRENCY }, 'plexai-sync started');

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'shutting down');
    try {
      await relay.stop();
      await queue.stop(); // waits for in-flight jobs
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
