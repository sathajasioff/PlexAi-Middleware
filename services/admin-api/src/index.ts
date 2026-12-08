import { disconnectPrisma, getPrisma } from '@plexai-mw/db';
import { createLogger } from '@plexai-mw/logger';
import { ALL_QUEUES, QueueClient } from '@plexai-mw/queue';
import { loadAdminApiConfig } from './config.js';
import { buildServer } from './server.js';

// admin-api: private API for the dashboard (public URL, every route but login needs an admin).
// Reads events and jobs; its only write to the queue is retrying failed jobs. Runs no jobs.

async function main() {
  const config = loadAdminApiConfig();
  const logger = createLogger('admin-api', { level: config.LOG_LEVEL });
  const prisma = getPrisma();
  const queue = new QueueClient({ connectionString: config.DATABASE_URL, logger });
  await queue.start(ALL_QUEUES); // so job lookups work even before every worker has run once

  const app = await buildServer({ config, prisma, queue, logger });
  await app.listen({ port: config.listenPort, host: config.HOST });

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'shutting down');
    try {
      await app.close();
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
