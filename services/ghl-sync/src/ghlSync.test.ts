import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { GHL_FIELDS, GHL_TAGS, type PlexaiEvent } from '@plexai-mw/contracts';
import { disconnectPrisma, findContactByEmail, getPrisma, linkContact } from '@plexai-mw/db';
import { createLogger } from '@plexai-mw/logger';
import type { JobContext } from '@plexai-mw/queue';
import { resolveContactId } from './contacts.js';
import type { GhlApi, GhlSyncDeps } from './deps.js';
import { applyTags } from './jobs/applyTags.js';
import { ghlChangesFor, handlePlexaiEvent } from './jobs/handlePlexaiEvent.js';
import { updatePipeline } from './jobs/updatePipeline.js';
import { TokenBucket } from './rateLimiter.js';
import { StageResolver } from './stages.js';

/** In-memory GHL that records calls. */
export function fakeGhl() {
  const calls: Array<[string, ...unknown[]]> = [];
  const api: GhlApi = {
    upsertContact: async (input) => (calls.push(['upsertContact', input]), { id: `c_new_${randomUUID()}`, isNew: true }),
    addTags: async (id, tags) => void (tags.length && calls.push(['addTags', id, tags])),
    removeTags: async (id, tags) => void (tags.length && calls.push(['removeTags', id, tags])),
    updateCustomFields: async (id, fields) => void calls.push(['updateCustomFields', id, fields]),
    upsertOpportunity: async (input) => (calls.push(['upsertOpportunity', input]), { id: 'o_1' }),
    getPipelines: async () => (
      calls.push(['getPipelines']),
      [{ id: 'p_1', name: 'Sales', stages: [{ id: 's_pending', name: 'Pending Payment' }, { id: 's_won', name: 'Won' }] }]
    ),
  };
  return { api, calls };
}

const ctx = (): JobContext => ({
  jobId: randomUUID(),
  queue: 'test',
  retryCount: 0,
  signal: new AbortController().signal,
  log: createLogger('ghl-sync-test', { level: 'silent' }),
});

describe('TokenBucket', () => {
  it('allows a burst up to capacity, then paces requests', async () => {
    let t = 0;
    const slept: number[] = [];
    const bucket = new TokenBucket({ capacity: 3, windowMs: 3000, now: () => t, sleep: async (ms) => void (slept.push(ms), (t += ms)) });
    for (let i = 0; i < 5; i++) await bucket.take();
    expect(slept).toEqual([1000, 1000]); // 1 token per second once the burst is used
    t += 10_000;
    expect(bucket.available()).toBe(3); // never above capacity
  });

  it('serves concurrent callers in order and never exceeds the rate', async () => {
    let t = 0;
    const bucket = new TokenBucket({ capacity: 2, windowMs: 1000, now: () => t, sleep: async (ms) => void (t += ms) });
    const times: number[] = [];
    await Promise.all(Array.from({ length: 6 }, () => bucket.take().then(() => times.push(t))));
    expect(times).toEqual([0, 0, 500, 1000, 1500, 2000]);
  });
});

describe('StageResolver', () => {
  it('maps names case-insensitively and caches pipelines', async () => {
    const ghl = fakeGhl();
    const r = new StageResolver(ghl.api, 'p_1');
    expect(await r.stageId('pending payment')).toBe('s_pending');
    expect(await r.stageId('Won')).toBe('s_won');
    expect(ghl.calls.filter((c) => c[0] === 'getPipelines')).toHaveLength(1);
  });

  it('reloads once for an unknown stage, then fails clearly', async () => {
    const ghl = fakeGhl();
    const r = new StageResolver(ghl.api, 'p_1');
    await r.stageId('Won');
    await expect(r.stageId('Lost')).rejects.toThrow('GHL stage "Lost" not found');
    expect(ghl.calls.filter((c) => c[0] === 'getPipelines')).toHaveLength(2);
    await expect(new StageResolver(ghl.api, 'nope').stageId('Won')).rejects.toThrow('pipeline nope not found');
  });
});

describe('ghlChangesFor', () => {
  const base = { id: 'e', occurredAt: '2026-01-01T00:00:00Z' };
  it('maps each PlexAi event to tags and fields', () => {
    expect(ghlChangesFor({ ...base, type: 'user.inactive', data: { userId: 'u', days: 14 } })).toEqual({
      add: ['plexai - inactive 14d'],
      remove: [],
      fields: {},
    });
    expect(
      ghlChangesFor({ ...base, type: 'plan.renewed', data: { userId: 'u', plan: '1_year', endsAt: '2027-01-01T00:00:00Z' } }),
    ).toEqual({
      add: [GHL_TAGS.renewed],
      remove: [GHL_TAGS.expired, GHL_TAGS.cancelled],
      fields: { [GHL_FIELDS.plan]: '1_year', [GHL_FIELDS.planEndsAt]: '2027-01-01T00:00:00Z', [GHL_FIELDS.plexaiStatus]: 'active' },
    });
  });
});

describe('updatePipeline without GHL_PIPELINE_ID', () => {
  it('skips without calling GHL', async () => {
    const ghl = fakeGhl();
    await updatePipeline({ prisma: {} as never, ghl: ghl.api }, { eventId: randomUUID(), email: 'a@b.co', ghlContactId: 'c', stage: 'Won' }, ctx());
    expect(ghl.calls).toEqual([]);
  });
});

describe.skipIf(!process.env.DATABASE_URL)('ghl-sync jobs (against Postgres)', () => {
  const prisma = getPrisma();
  const emails: string[] = [];
  const eventIds: string[] = [];
  const email = () => {
    const e = `ghl+${randomUUID()}@example.com`;
    emails.push(e);
    return e;
  };
  const deps = (ghl = fakeGhl()): GhlSyncDeps & { calls: typeof ghl.calls } => ({
    prisma,
    ghl: ghl.api,
    stages: new StageResolver(ghl.api, 'p_1'),
    calls: ghl.calls,
  });
  async function storeEvent(event: PlexaiEvent) {
    const row = await prisma.event.create({
      data: { externalId: `plexai:${event.id}`, source: 'plexai', type: event.type, payload: event },
    });
    eventIds.push(row.id);
    return row.id;
  }

  afterAll(async () => {
    await prisma.contactMap.deleteMany({ where: { email: { in: emails } } });
    await prisma.event.deleteMany({ where: { id: { in: eventIds } } });
    await disconnectPrisma();
  });

  it('resolveContactId: job id, then ContactMap, then GHL upsert (remembered)', async () => {
    const d = deps();
    const e = email();
    expect(await resolveContactId(d, { email: e, ghlContactId: 'given' })).toBe('given');
    const first = await resolveContactId(d, { email: e });
    const second = await resolveContactId(d, { email: e });
    expect(second).toBe(first);
    expect(d.calls.filter((c) => c[0] === 'upsertContact')).toHaveLength(1);
    expect(await findContactByEmail(prisma, e)).toMatchObject({ ghlContactId: first });
  });

  it('applyTags adds and removes on the resolved contact', async () => {
    const d = deps();
    await applyTags(d, { eventId: randomUUID(), email: email(), ghlContactId: 'c_9', add: ['a'], remove: ['b'] }, ctx());
    expect(d.calls).toEqual([
      ['addTags', 'c_9', ['a']],
      ['removeTags', 'c_9', ['b']],
    ]);
  });

  it('updatePipeline upserts the opportunity in the named stage', async () => {
    const d = deps();
    await updatePipeline(d, { eventId: randomUUID(), email: 'x@y.co', ghlContactId: 'c_9', stage: 'Pending Payment' }, ctx());
    expect(d.calls.at(-1)).toEqual([
      'upsertOpportunity',
      { pipelineId: 'p_1', stageId: 's_pending', contactId: 'c_9', name: 'PlexAi - x@y.co' },
    ]);
  });

  it('handlePlexaiEvent: user.registered upserts + links, later events use the link', async () => {
    const d = deps();
    const e = email();
    const userId = `usr_${randomUUID()}`;
    const registered = await storeEvent({
      id: randomUUID(),
      type: 'user.registered',
      occurredAt: '2026-01-01T00:00:00Z',
      data: { userId, email: e, name: 'Jane', phone: null, language: 'fr' },
    });
    await handlePlexaiEvent(d, { eventId: registered }, ctx());
    const link = await findContactByEmail(prisma, e);
    expect(link).toMatchObject({ plexaiUserId: userId, ghlContactId: expect.stringMatching(/^c_new_/) });
    expect(d.calls).toContainEqual(['addTags', link!.ghlContactId, [GHL_TAGS.registered]]);

    const expired = await storeEvent({ id: randomUUID(), type: 'plan.expired', occurredAt: '2026-02-01T00:00:00Z', data: { userId, plan: '1_year' } });
    await handlePlexaiEvent(d, { eventId: expired }, ctx());
    expect(d.calls).toContainEqual(['addTags', link!.ghlContactId, [GHL_TAGS.expired]]);
    expect(d.calls.at(-1)).toEqual(['updateCustomFields', link!.ghlContactId, { [GHL_FIELDS.plexaiStatus]: 'expired' }]);
  });

  it('handlePlexaiEvent: skips an event for an unlinked PlexAi user', async () => {
    const d = deps();
    const id = await storeEvent({ id: randomUUID(), type: 'user.first_login', occurredAt: '2026-01-01T00:00:00Z', data: { userId: 'usr_unknown', at: '2026-01-01T00:00:00Z' } });
    await handlePlexaiEvent(d, { eventId: id }, ctx());
    expect(d.calls).toEqual([]);
  });

  it('handlePlexaiEvent: a missing Event fails the job (retried)', async () => {
    await expect(handlePlexaiEvent(deps(), { eventId: randomUUID() }, ctx())).rejects.toThrow('not found');
  });

  it('linkContact keeps existing GHL ids (no silent relink)', async () => {
    const e = email();
    await linkContact(prisma, { email: e, ghlContactId: 'c_keep' });
    expect(await resolveContactId(deps(), { email: e })).toBe('c_keep');
  });
});
