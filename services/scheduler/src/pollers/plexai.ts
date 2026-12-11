import type { PlexaiUserRecord } from '@plexai-mw/clients';
import { prismaOutbox, type PrismaClient } from '@plexai-mw/db';
import type { Logger } from '@plexai-mw/logger';
import { QUEUES } from '@plexai-mw/queue';
import { pollStart, runPoll, type PollResult } from '../cursor.js';
import type { SchedulerDeps } from '../deps.js';
import { diffUser } from './plexaiDiff.js';

const time = (iso: string | null | undefined) => (iso ? new Date(iso) : null);

/**
 * poll-plexai: users changed since the cursor (`GET /users?updated_since=`) -> compared with the
 * snapshot -> PlexAi Events -> `ghl.handlePlexaiEvent` jobs. Cursor: `updatedAt` (ISO) of the
 * newest user processed. Each user is handled in one transaction: its Events, their jobs (outbox)
 * and its new snapshot are written together, so a change is turned into Events exactly once.
 */
export async function pollPlexai(deps: SchedulerDeps, log: Logger, signal?: AbortSignal): Promise<PollResult> {
  const now = deps.now ?? (() => new Date());
  const { overlapSeconds, initialLookbackHours } = deps.settings;
  return runPoll(
    deps.prisma,
    'plexai',
    async (cursor) => {
      const since = pollStart(cursor ? new Date(cursor) : null, now(), overlapSeconds, initialLookbackHours);
      const users = await deps.plexai.listUsersUpdatedSince(since, { signal });
      let ingested = 0;
      let newest = cursor ? new Date(cursor) : null;
      let earliestDeferred: Date | null = null;
      for (const u of users) {
        const updatedAt = new Date(u.updatedAt);
        const r = await applyUser(deps.prisma, deps, u, log, now(), deps.settings.registrationGraceSeconds);
        ingested += r.created;
        if (r.deferred) {
          if (!earliestDeferred || updatedAt < earliestDeferred) earliestDeferred = updatedAt;
        } else if (!newest || updatedAt > newest) newest = updatedAt;
      }
      // A deferred user must be read again: the cursor stops just before it.
      if (earliestDeferred && (!newest || newest >= earliestDeferred)) newest = new Date(earliestDeferred.getTime() - 1);
      return { cursor: newest?.toISOString() ?? null, fetched: users.length, ingested };
    },
    now,
  );
}

/**
 * Diff one user against its snapshot and store the resulting Events. Returns how many were new.
 *
 * `deferred`: a user seen for the first time, not linked in ContactMap and created less than
 * `graceSeconds` ago is left for a later run. It may be one plexai.createUser has just created
 * and is about to link (a GHL signup), which must not be reported as a PlexAi registration.
 */
export async function applyUser(
  prisma: PrismaClient,
  deps: Pick<SchedulerDeps, 'queue'>,
  u: PlexaiUserRecord,
  log: Logger,
  now: Date = new Date(),
  graceSeconds = 0,
): Promise<{ created: number; deferred: boolean }> {
  return prisma.$transaction(async (tx) => {
    const prev = await tx.plexaiUserSnapshot.findUnique({ where: { plexaiUserId: u.id } });
    // Re-read inside the overlap window: nothing changed since the snapshot.
    if (prev && prev.remoteUpdatedAt >= new Date(u.updatedAt)) return { created: 0, deferred: false };

    const email = u.email.trim().toLowerCase();
    const linked = Boolean(await tx.contactMap.findFirst({ where: { OR: [{ plexaiUserId: u.id }, { email }] }, select: { id: true } }));
    if (!prev && !linked && now.getTime() - new Date(u.createdAt).getTime() < graceSeconds * 1000) {
      return { created: 0, deferred: true };
    }
    const planEndsAt = time(u.planEndsAt);
    const ownPlanEnd = planEndsAt
      ? Boolean(await tx.subscription.findFirst({ where: { plexaiUserId: u.id, endsAt: planEndsAt }, select: { id: true } }))
      : false;

    const { events, skipped } = diffUser(prev, u, { linked, ownPlanEnd });
    if (skipped.length) log.warn({ plexaiUserId: u.id, skipped }, 'plexai change not turned into an event: incomplete data');

    let created = 0;
    if (events.length) {
      const existing = new Set(
        (await tx.event.findMany({ where: { externalId: { in: events.map((e) => e.id) } }, select: { externalId: true } })).map((r) => r.externalId),
      );
      for (const e of events) {
        if (existing.has(e.id)) continue;
        const row = await tx.event.create({
          data: { externalId: e.id, source: 'plexai', type: e.type, payload: e as object },
          select: { id: true },
        });
        await deps.queue.publish(QUEUES.ghlHandlePlexaiEvent, { eventId: row.id }, { outbox: prismaOutbox(tx) });
        log.info({ eventId: row.id, type: e.type, plexaiUserId: u.id }, 'plexai event ingested');
        created++;
      }
    }

    const snapshot = {
      email,
      status: u.status ?? null,
      plan: u.plan ?? null,
      planEndsAt,
      firstLoginAt: time(u.firstLoginAt),
      lastLoginAt: time(u.lastLoginAt),
      deletedAt: time(u.deletedAt),
      remoteUpdatedAt: new Date(u.updatedAt),
    };
    await tx.plexaiUserSnapshot.upsert({ where: { plexaiUserId: u.id }, create: { plexaiUserId: u.id, ...snapshot }, update: snapshot });
    return { created, deferred: false };
  });
}
