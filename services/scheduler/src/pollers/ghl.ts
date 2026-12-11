import type { GhlFormSubmission } from '@plexai-mw/clients';
import type { Logger } from '@plexai-mw/logger';
import { QUEUES } from '@plexai-mw/queue';
import { pollStart, runPoll, type PollResult } from '../cursor.js';
import type { SchedulerDeps } from '../deps.js';
import { existingExternalIds, ingestEvent } from '../ingest.js';
import { submissionToEvent } from './ghlForm.js';

export const ghlExternalId = (submissionId: string) => `ghl:submission:${submissionId}`;

/**
 * poll-ghl: new form submissions -> `form.submitted` Events -> `plexai.createUser` jobs.
 * Cursor: `createdAt` (ISO) of the newest submission stored. A submission that can't be used
 * (missing email, unknown plan, ...) is stored as a `form.invalid` Event marked failed, so it shows
 * on the dashboard, and gets no job.
 */
export async function pollGhl(deps: SchedulerDeps, log: Logger, signal?: AbortSignal): Promise<PollResult> {
  const now = deps.now ?? (() => new Date());
  const { overlapSeconds, initialLookbackHours, ghlForm } = deps.settings;
  return runPoll(
    deps.prisma,
    'ghl',
    async (cursor) => {
      const to = now();
      const from = pollStart(cursor ? new Date(cursor) : null, to, overlapSeconds, initialLookbackHours);
      const formIds = ghlForm.formIds.length ? ghlForm.formIds : [undefined];
      const fetched: GhlFormSubmission[] = [];
      for (const formId of formIds) fetched.push(...(await deps.ghl.listFormSubmissions({ from, to, formId }, { signal })));

      // The API filters by day: keep only what is inside the window, oldest first.
      const items = fetched
        .map((s) => ({ s, at: new Date(s.createdAt) }))
        .filter(({ at }) => !Number.isNaN(at.getTime()) && at >= from)
        .sort((a, b) => a.at.getTime() - b.at.getTime() || a.s.id.localeCompare(b.s.id));
      const seen = await existingExternalIds(deps.prisma, items.map(({ s }) => ghlExternalId(s.id)));

      let ingested = 0;
      let newest = cursor ? new Date(cursor) : null;
      for (const { s, at } of items) {
        if (!newest || at > newest) newest = at;
        const externalId = ghlExternalId(s.id);
        if (seen.has(externalId)) continue;
        const mapped = submissionToEvent(s, ghlForm);
        if (mapped.ok) {
          const event = mapped.event;
          const r = await ingestEvent(deps, {
            source: 'ghl',
            externalId,
            type: event.type,
            payload: s as object,
            job: {
              queue: QUEUES.plexaiCreateUser,
              data: (eventId) => ({
                eventId,
                email: event.email,
                name: event.name,
                phone: event.phone,
                language: event.language,
                ghlContactId: event.contactId,
              }),
            },
          });
          if (!r.duplicate) ingested++;
          log.info({ eventId: r.eventId, duplicate: r.duplicate }, 'ghl form submission ingested');
        } else {
          const r = await ingestEvent(deps, {
            source: 'ghl',
            externalId,
            type: 'form.invalid',
            payload: s as object,
            rejected: `Form submission not usable: ${mapped.problems.join('; ')}`,
          });
          if (!r.duplicate) ingested++;
          log.warn({ eventId: r.eventId, problems: mapped.problems }, 'ghl form submission rejected');
        }
      }
      return { cursor: newest?.toISOString() ?? null, fetched: fetched.length, ingested };
    },
    now,
  );
}
