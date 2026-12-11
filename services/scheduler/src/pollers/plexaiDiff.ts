import type { PlexaiUserRecord } from '@plexai-mw/clients';
import { PlanSchema, PlexaiEventSchema, type PlexaiEvent } from '@plexai-mw/contracts';

/** What the poller remembers about a user (a `PlexaiUserSnapshot` row). */
export interface UserSnapshot {
  status: string | null;
  plan: string | null;
  planEndsAt: Date | null;
  firstLoginAt: Date | null;
  lastLoginAt: Date | null;
  deletedAt: Date | null;
}

export interface DiffContext {
  /** The user is already in ContactMap: the middleware created them (GHL signup), not PlexAi. */
  linked: boolean;
  /** The user's new `planEndsAt` is one the middleware set itself (a Subscription it activated). */
  ownPlanEnd: boolean;
}

const time = (iso: string | null | undefined) => (iso ? new Date(iso) : null);
const same = (a: Date | null, b: Date | null) => (a?.getTime() ?? null) === (b?.getTime() ?? null);

/** `plexai:<kind>:<userId>[:<qualifier>]`: one Event per change, however often it is read. */
export const plexaiEventId = (kind: string, userId: string, qualifier?: string) =>
  ['plexai', kind, userId, qualifier].filter(Boolean).join(':');

/**
 * Compare a fetched user with the last snapshot and return the events that change implies.
 * `prev` null = first time the poller sees this user. Pure: no I/O.
 *
 * - user.registered   first seen, and not created by the middleware (`linked`)
 * - user.first_login  firstLoginAt set for the first time
 * - plan.renewed      planEndsAt moved later, unless the middleware set it (`ownPlanEnd`)
 * - plan.expired      status became `expired`
 * - plan.cancelled    status became `cancelled`
 * A deleted user (deletedAt) produces no event; the snapshot keeps the deletion (open question in
 * docs/EVENTS.md). Events whose data is incomplete (e.g. no valid plan) are skipped and reported.
 */
export function diffUser(
  prev: UserSnapshot | null,
  u: PlexaiUserRecord,
  ctx: DiffContext,
): { events: PlexaiEvent[]; skipped: string[] } {
  const candidates: unknown[] = [];
  const firstLoginAt = time(u.firstLoginAt);
  const planEndsAt = time(u.planEndsAt);
  const plan = PlanSchema.safeParse(u.plan).success ? u.plan : prev && PlanSchema.safeParse(prev.plan).success ? prev.plan : null;
  const envelope = (kind: string, type: string, occurredAt: string, data: object, qualifier?: string) => ({
    id: plexaiEventId(kind, u.id, qualifier),
    type,
    occurredAt,
    data: { userId: u.id, ...data },
  });

  if (u.deletedAt) return { events: [], skipped: [] };

  if (!prev && !ctx.linked) {
    candidates.push(
      envelope('registered', 'user.registered', u.createdAt, {
        email: u.email,
        name: u.name?.trim() || u.email.split('@')[0],
        phone: u.phone ?? null,
        language: u.language === 'fr' ? 'fr' : 'en',
      }),
    );
  }

  if (firstLoginAt && !prev?.firstLoginAt) {
    candidates.push(envelope('first_login', 'user.first_login', u.firstLoginAt!, { at: u.firstLoginAt }));
  }

  if (prev && planEndsAt && (!prev.planEndsAt || planEndsAt > prev.planEndsAt) && !same(planEndsAt, prev.planEndsAt) && !ctx.ownPlanEnd) {
    candidates.push(envelope('renewed', 'plan.renewed', u.updatedAt, { plan, endsAt: u.planEndsAt }, planEndsAt.toISOString()));
  }

  if (prev && u.status === 'expired' && prev.status !== 'expired') {
    candidates.push(envelope('expired', 'plan.expired', u.updatedAt, { plan }, u.updatedAt));
  }

  if (prev && u.status === 'cancelled' && prev.status !== 'cancelled') {
    candidates.push(envelope('cancelled', 'plan.cancelled', u.updatedAt, { reason: 'Cancelled in PlexAi' }, u.updatedAt));
  }

  const events: PlexaiEvent[] = [];
  const skipped: string[] = [];
  for (const c of candidates) {
    const parsed = PlexaiEventSchema.safeParse(c);
    if (parsed.success) events.push(parsed.data);
    else skipped.push(`${(c as { type: string }).type}: ${[...new Set(parsed.error.issues.map((i) => i.path.join('.')))].join(', ')}`);
  }
  return { events, skipped };
}
