// Phase 6 "Done when" check (docs/ROADMAP.md), LOCAL rehearsal:
//   any user's events can be found, failure reason seen, and retried from the dashboard.
//
// The dashboard is a thin UI over admin-api, so this drives admin-api over HTTP exactly as the
// dashboard does (same endpoints, Bearer session). Real gateway, Postgres, pg-boss, plexai-sync and
// ghl-sync with monitoring; PlexAi and GHL are mock servers. PlexAi first rejects the signup (400:
// not retried automatically, event failed), then gets "fixed", and the admin's Retry completes it.
//
// Run: npm run check:phase6   (needs local Postgres + migrations, and the webhook secrets in .env)
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { GhlClient, PlexaiClient } from '@plexai-mw/clients';
import { GHL_STAGES } from '@plexai-mw/contracts';
import { disconnectPrisma, getPrisma, prismaEventStatusStore } from '@plexai-mw/db';
import { createLogger } from '@plexai-mw/logger';
import { ALL_QUEUES, QueueClient } from '@plexai-mw/queue';
import { hashPassword } from '@plexai-mw/security';
import { loadAdminApiConfig } from '../services/admin-api/src/config.js';
import { buildServer as buildAdminApi } from '../services/admin-api/src/server.js';
import { loadGatewayConfig } from '../services/gateway/src/config.js';
import { buildServer as buildGateway } from '../services/gateway/src/server.js';
import { TokenBucket } from '../services/ghl-sync/src/rateLimiter.js';
import { StageResolver } from '../services/ghl-sync/src/stages.js';
import { startGhlSync } from '../services/ghl-sync/src/worker.js';
import { startPlexaiSync } from '../services/plexai-sync/src/worker.js';

const gatewayConfig = loadGatewayConfig();
const adminConfig = loadAdminApiConfig();
const log = createLogger('phase6-check', { level: process.env.CHECK_LOG_LEVEL ?? 'silent' });

const results: Array<{ check: string; ok: boolean; detail: string }> = [];
const record = (check: string, ok: boolean, detail: string) => results.push({ check, ok, detail });

async function readJson(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : undefined;
}

function mockServer(handle: (method: string, path: string, body: any) => { status: number; body?: unknown }) {
  const hits: Array<{ method: string; path: string; body: any; status: number }> = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://mock');
    const body = await readJson(req);
    const out = handle(req.method ?? 'GET', url.pathname, body);
    hits.push({ method: req.method ?? 'GET', path: url.pathname, body, status: out.status });
    res.writeHead(out.status, { 'content-type': 'application/json' });
    res.end(out.body === undefined ? '' : JSON.stringify(out.body));
  });
  return { server, hits };
}
const listen = async (s: ReturnType<typeof createServer>) => {
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};

// PlexAi rejects the language until it is "fixed" (e.g. PlexAi deploys support for it).
let plexaiFixed = false;
const plexaiIds = new Map<string, string>();
const plexaiIdFor = (email: string) => {
  if (!plexaiIds.has(email)) plexaiIds.set(email, `usr_${randomUUID().slice(0, 8)}`);
  return plexaiIds.get(email)!;
};
const plexai = mockServer((method, path, body) => {
  if (method === 'POST' && path === '/users') {
    if (!plexaiFixed) return { status: 400, body: { error: { code: 'invalid_request', message: 'language not supported yet' } } };
    return { status: 201, body: { id: plexaiIdFor(body.email), email: body.email, status: 'pending_payment' } };
  }
  return { status: 404, body: { error: { code: 'not_found', message: path } } };
});
const ghl = mockServer((method, path) => {
  if (method === 'POST' && /\/tags$/.test(path)) return { status: 201, body: { tags: [] } };
  if (method === 'PUT' && /^\/contacts\/[^/]+$/.test(path)) return { status: 200, body: { contact: {} } };
  if (method === 'GET' && path === '/opportunities/pipelines')
    return { status: 200, body: { pipelines: [{ id: 'p_check', name: 'PlexAi', stages: [{ id: 's_pending', name: GHL_STAGES.pendingPayment }] }] } };
  if (method === 'POST' && path === '/opportunities/upsert') return { status: 200, body: { new: true, opportunity: { id: 'o_1' } } };
  return { status: 404, body: { message: path } };
});

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 30_000): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 300));
  }
  return undefined;
}

async function main() {
  const prisma = getPrisma();
  const [plexaiUrl, ghlUrl] = await Promise.all([listen(plexai.server), listen(ghl.server)]);
  const monitoring = { events: prismaEventStatusStore(prisma), alerts: { throttleSeconds: 1 } };
  const conn = { connectionString: gatewayConfig.DATABASE_URL, logger: log };
  const queues = [new QueueClient(conn), new QueueClient({ ...conn, monitoring }), new QueueClient({ ...conn, monitoring }), new QueueClient(conn)];
  const [gwQueue, plexaiQueue, ghlQueue, adminQueue] = queues as [QueueClient, QueueClient, QueueClient, QueueClient];
  await Promise.all(queues.map((q) => q.start(ALL_QUEUES)));

  const gateway = await buildGateway({ config: gatewayConfig, prisma, queue: gwQueue, logger: log });
  const gatewayUrl = await gateway.listen({ port: 0, host: '127.0.0.1' });
  const adminApi = await buildAdminApi({ config: adminConfig, prisma, queue: adminQueue, logger: log });
  const adminUrl = await adminApi.listen({ port: 0, host: '127.0.0.1' });

  const plexaiClient = new PlexaiClient({ baseUrl: plexaiUrl, apiKey: 'check-key' });
  const limiter = new TokenBucket({ capacity: 80, windowMs: 10_000 });
  const ghlClient = new GhlClient({ baseUrl: ghlUrl, locationId: 'loc_check', token: () => 'check-token', beforeRequest: () => limiter.take() });
  const poll = { pollingIntervalSeconds: 0.5 };
  await startPlexaiSync({ prisma, queue: plexaiQueue, plexai: plexaiClient }, poll);
  await startGhlSync({ prisma, queue: ghlQueue, ghl: ghlClient, stages: new StageResolver(ghlClient, 'p_check') }, poll);

  const tag = randomUUID().slice(0, 8);
  const adminEmail = `phase6-admin+${tag}@example.com`;
  const adminPassword = randomUUID();
  await prisma.adminUser.create({ data: { email: adminEmail, passwordHash: await hashPassword(adminPassword) } });

  const email = `phase6+${tag}@example.com`;
  const plexaiUserId = plexaiIdFor(email);
  const contactId = `c_form_${tag}`;
  const eventIds: string[] = [];
  let token = '';
  const admin = async <T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; json: T }> => {
    const res = await fetch(`${adminUrl}/api${path}`, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: (await res.json()) as T };
  };
  const signup = async (forEmail: string, ghlId: string) => {
    const res = await fetch(`${gatewayUrl}/webhooks/ghl`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-secret': gatewayConfig.GHL_WEBHOOK_SECRET },
      body: JSON.stringify({ type: 'form.submitted', contactId: ghlId, email: forEmail, name: 'Phase Six', selectedPlan: '1_year', language: 'fr' }),
    });
    const { eventId } = (await res.json()) as { eventId: string };
    eventIds.push(eventId);
    return eventId;
  };

  try {
    // A signup that PlexAi rejects, plus another user's signup that must not show up in the search.
    const eventId = await signup(email, contactId);
    eventIds.push(await signup(`someone-else+${tag}@example.com`, `c_other_${tag}`));
    const otherId = eventIds.at(-1)!;
    await waitFor(async () => (await prisma.event.findMany({ where: { id: { in: [eventId, otherId] }, status: 'failed' } })).length === 2);

    // 1. Admin signs in (no session: refused).
    const anonymous = await admin('GET', '/events');
    const login = await admin<{ token: string }>('POST', '/auth/login', { email: adminEmail, password: adminPassword });
    token = login.json.token;
    record('admin: sign-in required, then granted', anonymous.status === 401 && login.status === 200 && Boolean(token), `anonymous ${anonymous.status}, login ${login.status}`);

    // 2. Find the user's events by email.
    type Row = { id: string; status: string; type: string };
    const found = await admin<{ events: Row[] }>('GET', `/events?q=${encodeURIComponent(email)}`);
    const row = found.json.events.find((e) => e.id === eventId);
    record('find: events by the user\'s email', found.json.events.length === 1 && row?.status === 'failed', `${found.json.events.length} event(s): ${found.json.events.map((e) => `${e.type} ${e.status}`).join(', ')}`);
    const failedList = await admin<{ events: Row[] }>('GET', '/events?status=failed&limit=100');
    record('find: listed under status "failed"', failedList.json.events.some((e) => e.id === eventId), `${failedList.json.events.length} failed event(s) listed`);

    // 3. See why it failed.
    type Detail = { event: { lastError: string | null }; jobs: Array<{ queue: string; state: string; error: string | null; permanent: boolean }>; canRetry: boolean };
    const detail = await admin<Detail>('GET', `/events/${eventId}`);
    const job = detail.json.jobs.find((j) => j.queue === 'plexai.createUser');
    record(
      'reason: failed job + error shown',
      job?.state === 'failed' && Boolean(job.error?.includes('(400): language not supported yet')) && detail.json.canRetry,
      `${job?.queue} ${job?.state}: ${job?.error}${job?.permanent ? ' (not auto-retried)' : ''}`,
    );

    // 4. The cause is fixed; the admin clicks Retry.
    plexaiFixed = true;
    const callsBefore = plexai.hits.filter((h) => h.body?.email === email).length;
    const retry = await admin<{ retried: Array<{ queue: string }> }>('POST', `/events/${eventId}/retry`);
    const clicked = Date.now();
    record('retry: accepted', retry.status === 202 && retry.json.retried?.[0]?.queue === 'plexai.createUser', `HTTP ${retry.status}, ${JSON.stringify(retry.json.retried)}`);
    const done = await waitFor(async () => {
      const e = await prisma.event.findUnique({ where: { id: eventId } });
      return e?.status === 'done' ? e : undefined;
    }, 60_000);
    const tagged = await waitFor(() => ghl.hits.find((h) => h.path === `/contacts/${contactId}/tags` && h.status === 201));
    const tookMs = Date.now() - clicked;
    record('retry: event done, user created', Boolean(done) && plexai.hits.filter((h) => h.body?.email === email).length === callsBefore + 1, `status ${done?.status ?? 'not done'} ${(tookMs / 1000).toFixed(1)} s after the click, PlexAi user ${plexaiUserId}`);
    record('retry: flows on to GHL', Boolean(tagged), tagged ? `GHL tags on ${contactId}` : 'no tag call');
    const after = await admin<Detail>('GET', `/events/${eventId}`);
    record('detail: job now completed, no retry offered', after.json.jobs.find((j) => j.queue === 'plexai.createUser')?.state === 'completed' && !after.json.canRetry, after.json.jobs.map((j) => `${j.queue} ${j.state}`).join(', '));
    const again = await admin('POST', `/events/${eventId}/retry`);
    record('retry: second click is a no-op', again.status === 409, `HTTP ${again.status}`);

    // 5. Once linked, the PlexAi user id finds the same events too.
    const byUserId = await admin<{ events: Row[] }>('GET', `/events?q=${plexaiUserId}`);
    record('find: by PlexAi user id', byUserId.json.events.some((e) => e.id === eventId), `${byUserId.json.events.length} event(s)`);
  } finally {
    for (const q of ALL_QUEUES) {
      for (const id of eventIds) {
        const jobs = await gwQueue.boss.findJobs(q.name, { data: { eventId: id } });
        if (jobs.length) await gwQueue.boss.deleteJob(q.name, jobs.map((j) => j.id));
      }
    }
    await prisma.event.deleteMany({ where: { id: { in: eventIds } } });
    await prisma.contactMap.deleteMany({ where: { email: { in: [email, `someone-else+${tag}@example.com`] } } });
    await prisma.adminUser.deleteMany({ where: { email: adminEmail } });
    await Promise.all([gateway.close(), adminApi.close()]);
    await Promise.all(queues.map((q) => q.stop({ graceful: false })));
    plexai.server.close();
    ghl.server.close();
    await disconnectPrisma();

    const ok = results.length > 0 && results.every((r) => r.ok);
    console.log('\nPhase 6 check: find a user\'s events, see why one failed, retry it (local, admin-api over HTTP, mocked APIs)\n');
    for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.check.padEnd(42)} ${r.detail}`);
    console.log(ok ? '\nRESULT: PASS\n' : '\nRESULT: FAIL\n');
    process.exitCode = ok ? 0 : 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
