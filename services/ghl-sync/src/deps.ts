import type { GhlClient } from '@plexai-mw/clients';
import type { PrismaClient } from '@plexai-mw/db';
import type { StageResolver } from './stages.js';

export type GhlApi = Pick<
  GhlClient,
  'upsertContact' | 'addTags' | 'removeTags' | 'updateCustomFields' | 'upsertOpportunity' | 'getPipelines'
>;

export interface GhlSyncDeps {
  prisma: PrismaClient;
  ghl: GhlApi;
  /** Undefined when GHL_PIPELINE_ID is not set: pipeline jobs are skipped. */
  stages?: StageResolver;
}
