import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectPrisma, getPrisma } from '@plexai-mw/db';
import { createLogger } from '@plexai-mw/logger';
import { Worker } from 'bullmq';
import { ALL_QUEUES, QUEUES, QueueClient } from '@plexai-mw/queue';
import { hashPassword, signToken } from '@plexai-mw/security';
import { loadAdminApiConfig } from './config.js';
import { stringsIn } from './lib/search.js';
import { healthOf } from './routes/connections.js';
import { buildServer } from './server.js';

const JWT_SECRET = 'test-admin-jwt-secret-0123456789abcdef';
const baseEnv = { DATABASE_URL: 'postgres://u@localhost/db', REDIS_URL: 'redis://localhost:6379', ADMIN_JWT_SECRET: JWT_SECRET };

describe('admin-api units', () => {
  it('ADMIN_API_PORT wins over PORT; origins are split', () => {
    expect(loadAdminApiConfig({ ...baseEnv, PORT: '4000', ADMIN_API_PORT: '4100' }).listenPort).toBe(4100);
    expect(loadAdminApiConfig({ ...baseEnv, PORT: '8080' }).listenPort).toBe(8080);
    expect(loadAdminApiConfig({ ...baseEnv, DASHBOARD_ORIGIN: 'https://a.test, https://b.test' }).allowedOrigins).toEqual(['https://a.test', 'https://b.test']);
  });

  it('rates integration health from recent outcomes', () => {
    const now = Date.UTC(2026, 11, 8, 12);
    const ago = (h: number) => new Date(now - h * 3600_000);
    const s = (failed24h = 0, retrying = 0) => ({ completed24h: 1, failed24h, retrying });
    expect(healthOf(s(), null, null, now)).toBe('idle');
    expect(healthOf(s(), ago(1), null, now)).toBe('ok');
    expect(healthOf(s(1), ago(1), ago(2), now)).toBe('degraded');
    expect(healthOf(s(1), ago(2), ago(1), now)).toBe('failing');
    expect(healthOf(s(0, 3), ago(0), ago(1), now)).toBe('failing');
    expect(healthOf(s(), ago(1), ago(30), now)).toBe('ok');
  });

  it('collects payload strings for contact lookup', () => {
    expect([...stringsIn({ a: 'x', b: [1, 'y', { c: 'z' }], d: null })]).toEqual(['x', 'y', 'z']);
  });
});

describe.skipIf(!process.env.DATABASE_URL || !process.env.REDIS_URL)('admin-api (against Postgres + Redis)', () => {
  const prisma = getPrisma();
  const log = createLogger('admin-api-test', { level: 'silent' });
  const config = loadAdminApiConfig({ ...process.env, ADMIN_JWT_SECRET: JWT_SECRET, LOGIN_RATE_LIMIT_PER_MINUTE: '5' });
  let queue: QueueClient;
  let app: FastifyInstance;
  let token: string;

  const tag = randomUUID().slice(0, 8);
  const adminEmail = `admin+${tag}@example.com`;
  const password = 'a long test password';
  const userEmail = `jane+${tag}@example.com`;
  const plexaiUserId = `usr_${tag}`;
  const ghlContactId = `c_${tag}`;
  const eventIds: string[] = [];
  const jobIds: string[] = [];

  const api = (method: 'GET' | 'POST', url: string, body?: unknown, auth = token) =>
    app.inject({ method, url, payload: body as object, headers: auth ? { authorization: `Bearer ${auth}` } : {} });
  const newEvent = async (source: string, type: string, payload: object, status = 'done') => {
    const e = await prisma.event.create({ data: { externalId: `test:admin:${randomUUID()}`, source, type, payload, status } });
    eventIds.push(e.id);
    return e;
  };

  // Own Redis prefix: no worker runs these queues, so test jobs stay where the test puts them.
  const prefix = `test-${randomUUID().slice(0, 8)}`;
  beforeAll(async () => {
    queue = new QueueClient({ redisUrl: process.env.REDIS_URL!, logger: log, prefix });
    await queue.start(ALL_QUEUES);
    app = await buildServer({ config, prisma, queue, logger: log });
    await prisma.adminUser.create({ data: { email: adminEmail, passwordHash: await hashPassword(password) } });
    await prisma.contactMap.create({ data: { email: userEmail, plexaiUserId, ghlContactId } });
  });

  afterAll(async () => {
    for (const key of await queue.redis.keys(`${prefix}:*`)) await queue.redis.del(key);
    await prisma.event.deleteMany({ where: { id: { in: eventIds } } });
    await prisma.contactMap.deleteMany({ where: { email: userEmail } });
    await prisma.adminUser.deleteMany({ where: { email: adminEmail } });
    await app.close();
    await queue.stop({ graceful: false });
    await disconnectPrisma();
  });

  it('logs in with the right password only, and protects every other route', async () => {
    expect((await api('POST', '/api/auth/login', { email: adminEmail, password: 'wrong password!' }, '')).statusCode).toBe(401);
    expect((await api('POST', '/api/auth/login', { email: `nobody+${tag}@example.com`, password }, '')).json()).toEqual({ error: 'invalid_credentials' });

    const res = await api('POST', '/api/auth/login', { email: adminEmail.toUpperCase(), password }, '');
    expect(res.statusCode).toBe(200);
    token = res.json().token;
    expect(res.json().admin).toEqual({ email: adminEmail, role: 'admin' });

    expect((await api('GET', '/api/auth/me')).json()).toEqual({ admin: { email: adminEmail, role: 'admin' } });
    for (const url of ['/api/events', '/api/stats', '/api/connections', '/api/mappings', '/api/auth/me']) {
      expect((await api('GET', url, undefined, '')).statusCode).toBe(401);
      expect((await api('GET', url, undefined, 'not.a.token')).statusCode).toBe(401);
    }
    // A validly signed token for an admin that doesn't exist (e.g. deleted) is refused.
    const ghost = signToken({ sub: randomUUID() }, JWT_SECRET, 600).token;
    expect((await api('GET', '/api/auth/me', undefined, ghost)).statusCode).toBe(401);
  });

  it('rate-limits login attempts per IP', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) codes.push((await api('POST', '/api/auth/login', { email: adminEmail, password: 'nope' }, '')).statusCode);
    expect(codes).toContain(429);
  });

  it('finds every event of a user from their email, including PlexAi events that only carry the user id', async () => {
    const form = await newEvent('ghl', 'form.submitted', { email: userEmail, contactId: ghlContactId });
    const login = await newEvent('plexai', 'user.first_login', { data: { userId: plexaiUserId } }, 'failed');
    await newEvent('plexai', 'user.first_login', { data: { userId: 'someone_else' } });

    const res = await api('GET', `/api/events?q=${encodeURIComponent(userEmail.toUpperCase())}`);
    expect(res.statusCode).toBe(200);
    expect(res.json().events.map((e: { id: string }) => e.id).sort()).toEqual([form.id, login.id].sort());

    const failedOnly = await api('GET', `/api/events?q=${plexaiUserId}&status=failed`);
    expect(failedOnly.json().events.map((e: { id: string }) => e.id)).toEqual([login.id]);
    expect((await api('GET', '/api/events?status=bogus')).statusCode).toBe(400);
  });

  it('paginates newest first with a cursor', async () => {
    const source = `test-${tag}`;
    for (let i = 0; i < 3; i++) await newEvent(source, 'page.test', { i });
    const first = (await api('GET', `/api/events?source=${source}&limit=2`)).json();
    const second = (await api('GET', `/api/events?source=${source}&limit=2&cursor=${first.nextCursor}`)).json();
    expect(first.events).toHaveLength(2);
    expect(second.events).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.events, ...second.events].map((e: { id: string }) => e.id)).size).toBe(3);
  });

  it('shows the failure reason per job and retries only the failed job', async () => {
    const event = await newEvent('billing', 'plan.expired', { subscriptionId: randomUUID(), plexaiUserId }, 'failed');
    // A job that used up all 6 attempts: its earlier attempts are recorded directly, then a worker
    // driven by hand takes it once more and fails it, the way the queue monitoring leaves it.
    const jobId = await queue.publish(QUEUES.plexaiUpdateStatus, { eventId: event.id, plexaiUserId, action: 'expire' });
    jobIds.push(jobId);
    await queue.redis.hset(`${prefix}:${QUEUES.plexaiUpdateStatus.name}:${jobId}`, { atm: 5, ats: 5 });
    const worker = new Worker(QUEUES.plexaiUpdateStatus.name, null, { connection: queue.redis, prefix, autorun: false });
    const taken = await worker.getNextJob('test-token');
    expect(taken?.id).toBe(jobId);
    await taken!.moveToFailed(new Error('ApiError: plexai PATCH /users/x/status failed (503): down'), 'test-token');
    await worker.close();

    const detail = (await api('GET', `/api/events/${event.id}`)).json();
    expect(detail.canRetry).toBe(true);
    expect(detail.contact).toEqual({ email: userEmail, plexaiUserId, ghlContactId });
    expect(detail.jobs).toEqual([
      expect.objectContaining({ queue: 'plexai.updateStatus', id: jobId, state: 'failed', attempts: 6, maxAttempts: 6, error: expect.stringContaining('(503): down') }),
    ]);

    const retry = await api('POST', `/api/events/${event.id}/retry`);
    expect(retry.statusCode).toBe(202);
    expect(retry.json()).toEqual({ retried: [{ queue: 'plexai.updateStatus', jobId }] });
    expect((await prisma.event.findUniqueOrThrow({ where: { id: event.id } })).status).toBe('pending');
    expect(await (await queue.queueFor(QUEUES.plexaiUpdateStatus).getJob(jobId))!.getState()).toBe('waiting');
    const retried = (await api('GET', `/api/events/${event.id}`)).json();
    expect(retried.jobs[0]).toMatchObject({ state: 'retry', attempts: 6, maxAttempts: 7 });

    // Nothing failed any more: a second click does nothing.
    expect((await api('POST', `/api/events/${event.id}/retry`)).statusCode).toBe(409);
    expect((await api('POST', `/api/events/${randomUUID()}/retry`)).statusCode).toBe(404);
  });

  it('serves stats, connection health and the mapping catalog', async () => {
    const stats = (await api('GET', '/api/stats?days=7')).json();
    expect(stats).toMatchObject({ days: 7, last24h: { received: expect.any(Number) } });
    expect(Array.isArray(stats.daily)).toBe(true);

    const { integrations } = (await api('GET', '/api/connections')).json();
    expect(integrations.map((i: { key: string }) => i.key)).toEqual(['plexai', 'ghl', 'stripe', 'alerts']);
    expect(['ok', 'degraded', 'failing', 'idle']).toContain(integrations[0].status);
    expect(JSON.stringify(integrations)).not.toMatch(/token|apiKey|secret/i);

    const { mappings } = (await api('GET', '/api/mappings')).json();
    expect(mappings).toContainEqual({ key: 'tag.pendingPayment', kind: 'tag', ghlName: 'plexai - pending payment' });
  });

  it('answers CORS preflight only for the dashboard origin', async () => {
    const allowed = await app.inject({ method: 'OPTIONS', url: '/api/events', headers: { origin: config.allowedOrigins[0]!, 'access-control-request-method': 'GET' } });
    expect(allowed.headers['access-control-allow-origin']).toBe(config.allowedOrigins[0]);
    const other = await app.inject({ method: 'OPTIONS', url: '/api/events', headers: { origin: 'https://evil.test', 'access-control-request-method': 'GET' } });
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
  });
});
