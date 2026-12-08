import type { JobData } from '@plexai-mw/contracts';
import type { JobContext } from '@plexai-mw/queue';
import { resolveContactId } from '../contacts.js';
import type { GhlSyncDeps } from '../deps.js';

/** Put the contact's opportunity in the named stage of GHL_PIPELINE_ID (upsert: one per contact). */
export async function updatePipeline(deps: GhlSyncDeps, data: JobData<'ghl.updatePipeline'>, ctx: JobContext) {
  if (!deps.stages) {
    ctx.log.warn({ stage: data.stage }, 'GHL_PIPELINE_ID not set: pipeline update skipped');
    return;
  }
  const stageId = await deps.stages.stageId(data.stage, ctx.signal);
  const contactId = await resolveContactId(deps, data, ctx.signal);
  const opp = await deps.ghl.upsertOpportunity(
    { pipelineId: deps.stages.pipelineId, stageId, contactId, name: `PlexAi - ${data.email}` },
    { signal: ctx.signal },
  );
  ctx.log.info({ ghlContactId: contactId, opportunityId: opp.id, stage: data.stage }, 'ghl pipeline stage updated');
}
