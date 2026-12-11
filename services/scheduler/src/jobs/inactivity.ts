import { PlexaiUserInactiveSchema } from '@plexai-mw/contracts';
import type { Logger } from '@plexai-mw/logger';
import { QUEUES } from '@plexai-mw/queue';
import { runPoll, type PollResult } from '../cursor.js';
import type { SchedulerDeps } from '../deps.js';
import { existingExternalIds, ingestEvent } from '../ingest.js';
import { plexaiEventId } from '../pollers/plexaiDiff.js';

const DAY = 86_400_000;

/** The largest threshold `days` has reached, or null. */
export function crossedThreshold(days: number, thresholds: readonly number[]): number | null {
  let hit: number | null = null;
  for (const t of thresholds) if (days >= t) hit = t;
  return hit;
}

/**
 * inactivity-check (daily): users whose last login (from the PlexAi snapshot) is older than a
 * threshold (7 / 14 / 30 days by default) -> `user.inactive` Events -> `ghl.handlePlexaiEvent`.
 * One Event per user, threshold and last login, so a user is told once per threshold per absence
 * and again only after they log in and go quiet again. Expired, cancelled and deleted users are
 * skipped.
 */
export async function inactivityCheck(deps: SchedulerDeps, log: Logger): Promise<PollResult> {
  const now = deps.now ?? (() => new Date());
  const thresholds = deps.settings.inactivityThresholds;
  return runPoll(
    deps.prisma,
    'inactivity',
    async () => {
      const at = now();
      const cutoff = new Date(at.getTime() - thresholds[0] * DAY);
      let fetched = 0;
      let ingested = 0;
      let after: string | undefined;
      for (;;) {
        const users = await deps.prisma.plexaiUserSnapshot.findMany({
          where: {
            lastLoginAt: { lt: cutoff },
            deletedAt: null,
            OR: [{ status: null }, { status: { notIn: ['expired', 'cancelled'] } }],
            ...(after ? { plexaiUserId: { gt: after } } : {}),
          },
          orderBy: { plexaiUserId: 'asc' },
          take: 500,
          select: { plexaiUserId: true, lastLoginAt: true },
        });
        if (!users.length) break;
        after = users[users.length - 1].plexaiUserId;
        fetched += users.length;

        const due = users.flatMap((u) => {
          const days = Math.floor((at.getTime() - u.lastLoginAt!.getTime()) / DAY);
          const t = crossedThreshold(days, thresholds);
          if (t === null) return [];
          const id = plexaiEventId('inactive', u.plexaiUserId, `${t}:${u.lastLoginAt!.toISOString()}`);
          return [{ id, payload: PlexaiUserInactiveSchema.parse({ id, type: 'user.inactive', occurredAt: at.toISOString(), data: { userId: u.plexaiUserId, days: t } }) }];
        });
        const seen = await existingExternalIds(deps.prisma, due.map((d) => d.id));
        for (const d of due) {
          if (seen.has(d.id)) continue;
          const r = await ingestEvent(deps, {
            source: 'plexai',
            externalId: d.id,
            type: 'user.inactive',
            payload: d.payload,
            job: { queue: QUEUES.ghlHandlePlexaiEvent, data: (eventId) => ({ eventId }) },
          });
          if (!r.duplicate) ingested++;
        }
      }
      log.info({ checked: fetched, ingested }, 'inactivity check done');
      return { cursor: null, fetched, ingested };
    },
    now,
  );
}
