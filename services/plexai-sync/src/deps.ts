import type { PlexaiClient } from '@plexai-mw/clients';
import type { PrismaClient } from '@plexai-mw/db';
import type { QueueClient } from '@plexai-mw/queue';

export interface PlexaiSyncDeps {
  prisma: PrismaClient;
  queue: QueueClient;
  plexai: Pick<PlexaiClient, 'createUser' | 'updateStatus' | 'activatePlan'>;
}
