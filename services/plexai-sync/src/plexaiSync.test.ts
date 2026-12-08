import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GHL_FIELDS, GHL_STAGES, GHL_TAGS } from '@plexai-mw/contracts';
import type { CreatedUser, PlexaiClient } from '@plexai-mw/clients';
import { disconnectPrisma, findContactByEmail, getPrisma, linkContact } from '@plexai-mw/db';
import { createLogger } from '@plexai-mw/logger';
import { QUEUES, QueueClient, type JobContext } from '@plexai-mw/queue';
import type { PlexaiSyncDeps } from './deps.js';
import { createUser } from './jobs/createUser.js';
import { activatePlan } from './jobs/activatePlan.js';
import { updateStatus } from './jobs/updateStatus.js';
import { PLEXAI_SYNC_QUEUES } from './worker.js';

const logger = createLogger('plexai-sync-test', { level: 'silent' });
const ctx = (): JobContext => ({ jobId: randomUUID(), queue: 'test', retryCount: 0, signal: new AbortController().signal, log: logger });

function fakePlexai(result: Partial<CreatedUser> = {}) {
  const calls: Array<[string, ...unknown[]]> = [];
  const api: PlexaiSyncDeps['plexai'] = {
    createUser: async (input, opts) => (
      calls.push(['createUser', input, opts?.idempotencyKey]),
      { id: `usr_${randomUUID()}`, status: 'pending_payment', created: true, ...result }
    ),
    updateStatus: async (id, action) => (calls.push(['updateStatus', id, action]), { id, email: 'x', status: 'suspended' }),
    activatePlan: (async (id: string, input: unknown, opts?: { idempotencyKey?: string }) => (
      calls.push(['activatePlan', id, input, opts?.idempotencyKey]), { id, email: 'x', status: 'active' }
    )) as PlexaiClient['activatePlan'],
  };
  return { api, calls };
}

describe.skipIf(!process.env.DATABASE_URL)('plexai-sync jobs (against Postgres)', () => {
  const prisma = getPrisma();
  let queue: QueueClient;
  const emails: string[] = [];
  const eventIds: string[] = [];
  const job = (overrides: Partial<{ email: string; ghlContactId: string }> = {}) => {
    const email = overrides.email ?? `signup+${randomUUID()}@example.com`;
    const eventId = randomUUID();
    emails.push(email);
    eventIds.push(eventId);
    return { eventId, email, name: 'Jane', phone: '+15145550000', language: 'fr' as const, ghlContactId: overrides.ghlContactId ?? `c_${randomUUID()}` };
  };
  const ghlJobs = async (eventId: string) => {
    const out: Record<string, unknown[]> = {};
    for (const q of [QUEUES.ghlApplyTags, QUEUES.ghlUpdatePipeline, QUEUES.ghlUpdateCustomFields]) {
      const jobs = await queue.boss.findJobs(q.name, { data: { eventId } });
      if (jobs.length) out[q.name] = jobs.map((j) => j.data);
    }
    return out;
  };

  beforeAll(async () => {
    queue = new QueueClient({ connectionString: process.env.DATABASE_URL!, logger });
    await queue.start(PLEXAI_SYNC_QUEUES);
  });

  afterAll(async () => {
    for (const eventId of eventIds) {
      for (const q of [QUEUES.ghlApplyTags, QUEUES.ghlUpdatePipeline, QUEUES.ghlUpdateCustomFields]) {
        const jobs = await queue.boss.findJobs(q.name, { data: { eventId } });
        if (jobs.length) await queue.boss.deleteJob(q.name, jobs.map((j) => j.id));
      }
    }
    await prisma.contactMap.deleteMany({ where: { email: { in: emails } } });
    await queue.stop({ graceful: false });
    await disconnectPrisma();
  });

  it('creates the PlexAi user, links it and enqueues the GHL follow-up jobs', async () => {
    const plexai = fakePlexai();
    const data = job();
    await createUser({ prisma, queue, plexai: plexai.api }, data, ctx());

    expect(plexai.calls[0]).toEqual([
      'createUser',
      { email: data.email, name: 'Jane', phone: '+15145550000', language: 'fr', ghlContactId: data.ghlContactId },
      data.eventId, // Idempotency-Key is stable across retries
    ]);
    const link = await findContactByEmail(prisma, data.email);
    expect(link).toMatchObject({ plexaiUserId: expect.stringMatching(/^usr_/), ghlContactId: data.ghlContactId });

    const ref = { eventId: data.eventId, email: data.email, ghlContactId: data.ghlContactId };
    expect(await ghlJobs(data.eventId)).toEqual({
      'ghl.applyTags': [{ ...ref, add: [GHL_TAGS.pendingPayment], remove: [] }],
      'ghl.updatePipeline': [{ ...ref, stage: GHL_STAGES.pendingPayment }],
      'ghl.updateCustomFields': [
        { ...ref, fields: { [GHL_FIELDS.plexaiUserId]: link!.plexaiUserId, [GHL_FIELDS.plexaiStatus]: 'pending_payment' } },
      ],
    });
  });

  it('is idempotent: a second run makes no API call and enqueues nothing', async () => {
    const plexai = fakePlexai();
    const data = job();
    await createUser({ prisma, queue, plexai: plexai.api }, data, ctx());
    await createUser({ prisma, queue, plexai: plexai.api }, data, ctx());
    expect(plexai.calls).toHaveLength(1);
    expect((await ghlJobs(data.eventId))['ghl.applyTags']).toHaveLength(1);
  });

  it('an existing paying PlexAi user (409) is linked but not tagged pending payment', async () => {
    const plexai = fakePlexai({ id: 'usr_existing_' + randomUUID(), status: 'active', created: false });
    const data = job();
    await createUser({ prisma, queue, plexai: plexai.api }, data, ctx());
    const jobs = await ghlJobs(data.eventId);
    expect(Object.keys(jobs)).toEqual(['ghl.updateCustomFields']);
  });

  it('nothing is linked or enqueued when the PlexAi call fails (the job retries)', async () => {
    const data = job();
    const failing: PlexaiSyncDeps['plexai'] = {
      ...fakePlexai().api,
      createUser: async () => {
        throw new Error('plexai down');
      },
    };
    await expect(createUser({ prisma, queue, plexai: failing }, data, ctx())).rejects.toThrow('plexai down');
    expect(await findContactByEmail(prisma, data.email)).toBeNull();
    expect(await ghlJobs(data.eventId)).toEqual({});
  });

  it('fills in the GHL id for a user already linked by a PlexAi webhook', async () => {
    const plexai = fakePlexai();
    const data = job();
    await linkContact(prisma, { email: data.email, plexaiUserId: `usr_${randomUUID()}` });
    await createUser({ prisma, queue, plexai: plexai.api }, data, ctx());
    expect(plexai.calls).toHaveLength(0);
    expect(await findContactByEmail(prisma, data.email)).toMatchObject({ ghlContactId: data.ghlContactId });
  });

  it('activatePlan sends the period with subscriptionId as Idempotency-Key', async () => {
    const plexai = fakePlexai();
    const subscriptionId = randomUUID();
    const period = { plan: '1_year' as const, startsAt: '2026-01-01T00:00:00Z', endsAt: '2027-01-01T00:00:00Z' };
    await activatePlan({ prisma, queue, plexai: plexai.api }, { eventId: randomUUID(), subscriptionId, plexaiUserId: 'usr_1', paymentRef: 'pi_1', ...period }, ctx());
    expect(plexai.calls).toEqual([['activatePlan', 'usr_1', { ...period, subscriptionId, paymentRef: 'pi_1' }, subscriptionId]]);
  });

  it('updateStatus calls PATCH /users/:id/status', async () => {
    const plexai = fakePlexai();
    await updateStatus({ prisma, queue, plexai: plexai.api }, { eventId: randomUUID(), plexaiUserId: 'usr_1', action: 'suspend' }, ctx());
    expect(plexai.calls).toEqual([['updateStatus', 'usr_1', 'suspend']]);
  });
});
