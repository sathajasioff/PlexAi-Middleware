import { GhlClient } from '@plexai-mw/clients';
import { disconnectPrisma, getPrisma, prismaEventStatusStore } from '@plexai-mw/db';
import { createLogger } from '@plexai-mw/logger';
import { QueueClient } from '@plexai-mw/queue';
import { loadGhlSyncConfig } from './config.js';
import { TokenBucket } from './rateLimiter.js';
import { StageResolver } from './stages.js';
import { TokenManager } from './tokenManager.js';
import { GHL_SYNC_QUEUES, startGhlSync } from './worker.js';

// ghl-sync: consumes ghl.* jobs and calls the GHL API v2, rate-limited. No HTTP server (rule 2).

async function main() {
  const config = loadGhlSyncConfig();
  const logger = createLogger('ghl-sync', { level: config.LOG_LEVEL });
  const prisma = getPrisma();
  const queue = new QueueClient({
    connectionString: config.DATABASE_URL,
    logger,
    // Event status + failure alerts (Phase 5): failed after max retries -> notification.sendAlert.
    monitoring: {
      events: prismaEventStatusStore(prisma),
      alerts: { warnAfterAttempts: config.ALERT_WARN_AFTER_ATTEMPTS, throttleSeconds: config.ALERT_THROTTLE_SECONDS },
    },
  });
  await queue.start(GHL_SYNC_QUEUES);

  const limiter = new TokenBucket({ capacity: config.GHL_RATE_LIMIT_PER_10S, windowMs: 10_000 });
  const tokens = new TokenManager(config.GHL_PRIVATE_INTEGRATION_TOKEN);
  const ghl = new GhlClient({
    baseUrl: config.GHL_API_BASE_URL,
    locationId: config.GHL_LOCATION_ID,
    token: () => tokens.getToken(),
    beforeRequest: () => limiter.take(),
  });
  const stages = config.GHL_PIPELINE_ID ? new StageResolver(ghl, config.GHL_PIPELINE_ID) : undefined;
  if (!stages) logger.warn('GHL_PIPELINE_ID not set: ghl.updatePipeline jobs will be skipped');

  await startGhlSync({ prisma, queue, ghl, stages }, { concurrency: config.WORKER_CONCURRENCY });
  logger.info({ concurrency: config.WORKER_CONCURRENCY, ratePer10s: config.GHL_RATE_LIMIT_PER_10S }, 'ghl-sync started');

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'shutting down');
    try {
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
