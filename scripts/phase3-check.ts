// Phase 3 "Done when" check (docs/ROADMAP.md), LOCAL rehearsal:
//   GHL form signup -> PlexAi user created -> GHL contact tagged, end to end.
//
// Everything real except the two external APIs: the gateway listens on HTTP, events go to
// Postgres, jobs go through pg-boss, plexai-sync and ghl-sync run their real job code with the
// real API clients and rate limiter. PlexAi and GHL are small mock HTTP servers that record what
// they receive, and fail once on purpose to prove retries (PlexAi 503 -> job retry; GHL 429 ->
// Retry-After honoured). The staging run with real APIs needs the credentials (see ROADMAP).
//
// Run: npm run check:phase3   (needs local Postgres + migrations, and the webhook secrets in .env)
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { GhlClient, PlexaiClient } from '@plexai-mw/clients';
import { GHL_FIELDS, GHL_STAGES, GHL_TAGS } from '@plexai-mw/contracts';
import { disconnectPrisma, getPrisma } from '@plexai-mw/db';
import { createLogger } from '@plexai-mw/logger';
import { ALL_QUEUES, QueueClient } from '@plexai-mw/queue';
import { signHmac } from '@plexai-mw/security';
import { loadGatewayConfig } from '../services/gateway/src/config.js';
import { buildServer } from '../services/gateway/src/server.js';
import { TokenBucket } from '../services/ghl-sync/src/rateLimiter.js';
import { StageResolver } from '../services/ghl-sync/src/stages.js';
import { startGhlSync } from '../services/ghl-sync/src/worker.js';
import { startPlexaiSync } from '../services/plexai-sync/src/worker.js';

const gatewayConfig = loadGatewayConfig();
const log = createLogger('phase3-check', { level: process.env.CHECK_LOG_LEVEL ?? 'warn' });

const results: Array<{ check: string; ok: boolean; detail: string }> = [];
const record = (check: string, ok: boolean, detail: string) => results.push({ check, ok, detail });

// --- mock external APIs -------------------------------------------------------------------------

interface Hit {
  method: string;
  path: string;
  auth: boolean;
  version?: string;
  idempotencyKey?: string;
  body: any;
  status: number;
}

async function readJson(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : undefined;
}

function mockServer(name: string, handle: (method: string, path: string, body: any) => { status: number; body?: unknown; headers?: Record<string, string> }) {
  const hits: Hit[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://mock');
    const body = await readJson(req);
    const out = handle(req.method ?? 'GET', url.pathname + url.search, body);
    hits.push({
      method: req.method ?? 'GET',
      path: url.pathname + url.search,
      auth: /^Bearer .+/.test(req.headers.authorization ?? ''),
      version: req.headers.version as string | undefined,
      idempotencyKey: req.headers['idempotency-key'] as string | undefined,
      body,
      status: out.status,
    });
    res.writeHead(out.status, { 'content-type': 'application/json', ...out.headers });
    res.end(out.body === undefined ? '' : JSON.stringify(out.body));
  });
  return { name, server, hits };
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

let plexaiUsersPosts = 0;
const plexaiUsers = new Map<string, string>();
const plexai = mockServer('plexai', (method, path, body) => {
  if (method === 'POST' && path === '/users') {
    if (++plexaiUsersPosts === 1) return { status: 503, body: { error: { code: 'unavailable', message: 'warming up' } } };
    const existing = plexaiUsers.get(body.email);
    if (existing) return { status: 409, body: { error: { code: 'user_exists', message: 'exists' }, id: existing } };
    const id = `usr_${randomUUID().slice(0, 8)}`;
    plexaiUsers.set(body.email, id);
    return { status: 201, body: { id, email: body.email, status: 'pending_payment' } };
  }
  return { status: 404, body: { error: { code: 'not_found', message: path } } };
});

let ghlTagPosts = 0;
const ghl = mockServer('ghl', (method, path) => {
  if (method === 'POST' && /^\/contacts\/[^/]+\/tags$/.test(path)) {
    if (++ghlTagPosts === 1) return { status: 429, body: { message: 'Too many requests' }, headers: { 'retry-after': '1' } };
    return { status: 201, body: { tags: [] } };
  }
  if (method === 'DELETE' && /\/tags$/.test(path)) return { status: 200, body: { tags: [] } };
  if (method === 'PUT' && /^\/contacts\/[^/]+$/.test(path)) return { status: 200, body: { contact: {} } };
  if (method === 'POST' && path === '/contacts/upsert') return { status: 200, body: { new: true, contact: { id: `c_${randomUUID().slice(0, 8)}` } } };
  if (method === 'GET' && path.startsWith('/opportunities/pipelines'))
    return { status: 200, body: { pipelines: [{ id: 'p_check', name: 'PlexAi', stages: [{ id: 's_pending', name: GHL_STAGES.pendingPayment }] }] } };
  if (method === 'POST' && path === '/opportunities/upsert') return { status: 200, body: { new: true, opportunity: { id: 'o_1' } } };
  return { status: 404, body: { message: path } };
});

// --- helpers ------------------------------------------------------------------------------------

async function waitFor<T>(what: string, fn: () => T | undefined | Promise<T | undefined>, timeoutMs = 60_000): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 250));
  }
  log.warn({ what }, 'timed out');
  return undefined;
}

async function main() {
  const prisma = getPrisma();
  const plexaiUrl = await listen(plexai.server);
  const ghlUrl = await listen(ghl.server);

  // One queue client per "service", like separate processes would have.
  const gwQueue = new QueueClient({ connectionString: gatewayConfig.DATABASE_URL, logger: log });
  const plexaiQueue = new QueueClient({ connectionString: gatewayConfig.DATABASE_URL, logger: log });
  const ghlQueue = new QueueClient({ connectionString: gatewayConfig.DATABASE_URL, logger: log });
  await Promise.all([gwQueue.start(ALL_QUEUES), plexaiQueue.start(ALL_QUEUES), ghlQueue.start(ALL_QUEUES)]);

  const app = await buildServer({ config: gatewayConfig, prisma, queue: gwQueue, logger: log });
  const gatewayUrl = await app.listen({ port: 0, host: '127.0.0.1' });

  const plexaiClient = new PlexaiClient({ baseUrl: plexaiUrl, apiKey: 'check-key' });
  const limiter = new TokenBucket({ capacity: 80, windowMs: 10_000 });
  const ghlClient = new GhlClient({ baseUrl: ghlUrl, locationId: 'loc_check', token: () => 'check-token', beforeRequest: () => limiter.take() });
  const poll = { pollingIntervalSeconds: 0.5 };
  await startPlexaiSync({ prisma, queue: plexaiQueue, plexai: plexaiClient }, poll);
  await startGhlSync({ prisma, queue: ghlQueue, ghl: ghlClient, stages: new StageResolver(ghlClient, 'p_check') }, poll);

  const email = `phase3+${randomUUID().slice(0, 8)}@example.com`;
  const contactId = `c_form_${randomUUID().slice(0, 8)}`;
  const eventIds: string[] = [];
  try {
    // 1. GHL form signup arrives at the gateway over HTTP, with the shared secret header.
    const body = JSON.stringify({ type: 'form.submitted', contactId, email, name: 'Phase Three', phone: '+15145550000', selectedPlan: '1_year', language: 'fr' });
    const send = () =>
      fetch(`${gatewayUrl}/webhooks/ghl`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-webhook-secret': gatewayConfig.GHL_WEBHOOK_SECRET }, body });
    const res = await send();
    const ack = (await res.json()) as { eventId: string; duplicate: boolean };
    eventIds.push(ack.eventId);
    record('gateway: signup accepted + stored', res.status === 200 && !ack.duplicate, `HTTP ${res.status}, Event ${ack.eventId}`);

    // 2. plexai-sync creates the user. First attempt gets a 503 and is retried by pg-boss.
    const created = await waitFor('plexai user', () => plexaiUsers.get(email));
    const posts = plexai.hits.filter((h) => h.method === 'POST' && h.path === '/users');
    record('plexai: user created (pending_payment)', Boolean(created), created ? `id ${created} after ${posts.length} attempts` : 'no user');
    record(
      'plexai: 503 retried with same Idempotency-Key',
      posts.length >= 2 && posts[0].status === 503 && posts.every((p) => p.idempotencyKey === ack.eventId && p.auth),
      posts.map((p) => p.status).join(' -> ') + ', key = event id',
    );

    // 3. ghl-sync tags the contact, sets custom fields and the pipeline stage.
    const tagged = await waitFor('ghl tag', () =>
      ghl.hits.find((h) => h.method === 'POST' && h.path === `/contacts/${contactId}/tags` && h.status === 201),
    );
    record('ghl: contact tagged "pending payment"', tagged?.body?.tags?.[0] === GHL_TAGS.pendingPayment, tagged ? `tags ${JSON.stringify(tagged.body.tags)}` : 'no tag call');
    const tagAttempts = ghl.hits.filter((h) => h.path === `/contacts/${contactId}/tags` && h.method === 'POST');
    record('ghl: 429 retried after Retry-After', tagAttempts[0]?.status === 429 && tagAttempts.at(-1)?.status === 201, tagAttempts.map((h) => h.status).join(' -> '));
    const fields = await waitFor('ghl fields', () => ghl.hits.find((h) => h.method === 'PUT' && h.path === `/contacts/${contactId}`));
    const userIdField = fields?.body?.customFields?.find((f: any) => f.key === GHL_FIELDS.plexaiUserId)?.field_value;
    record('ghl: custom field plexai_user_id set', userIdField === created, `plexai_user_id = ${userIdField}`);
    const opp = await waitFor('ghl opportunity', () => ghl.hits.find((h) => h.path === '/opportunities/upsert'));
    record('ghl: opportunity in "Pending Payment"', opp?.body?.pipelineStageId === 's_pending' && opp?.body?.contactId === contactId, opp ? `stage ${opp.body.pipelineStageId}` : 'no call');
    record('ghl: every call authenticated + versioned', ghl.hits.every((h) => h.auth && h.version === '2021-07-28'), `${ghl.hits.length} calls`);

    // 4. ContactMap links the three ids.
    const link = await prisma.contactMap.findUnique({ where: { email } });
    record('ContactMap: email <-> PlexAi <-> GHL', link?.plexaiUserId === created && link?.ghlContactId === contactId, link ? `${link.plexaiUserId} <-> ${link.ghlContactId}` : 'no row');

    // 5. Replaying the same GHL webhook creates nothing new.
    const postsBefore = plexai.hits.length;
    const replay = (await (await send()).json()) as { eventId: string; duplicate: boolean };
    await new Promise((r) => setTimeout(r, 2000));
    record('dedupe: replayed signup ignored', replay.duplicate && replay.eventId === ack.eventId && plexai.hits.length === postsBefore, `duplicate=${replay.duplicate}, no new PlexAi call`);

    // 6. A PlexAi webhook for the same user lands on the same GHL contact.
    const plexaiEvent = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'user.first_login', occurredAt: new Date().toISOString(), data: { userId: created, at: new Date().toISOString() } });
    const ts = String(Math.floor(Date.now() / 1000));
    const pres = await fetch(`${gatewayUrl}/webhooks/plexai`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-plexai-timestamp': ts, 'x-plexai-signature': `sha256=${signHmac(`${ts}.${plexaiEvent}`, gatewayConfig.PLEXAI_WEBHOOK_SECRET)}` },
      body: plexaiEvent,
    });
    eventIds.push(((await pres.json()) as { eventId: string }).eventId);
    const login = await waitFor('first login tag', () =>
      ghl.hits.find((h) => h.method === 'POST' && h.path === `/contacts/${contactId}/tags` && h.body?.tags?.[0] === GHL_TAGS.firstLogin),
    );
    record('plexai webhook -> same GHL contact tagged', Boolean(login), login ? `tag "${GHL_TAGS.firstLogin}" on ${contactId}` : 'no tag call');
  } finally {
    // Clean up what this run created.
    for (const q of ALL_QUEUES) {
      for (const eventId of eventIds) {
        const jobs = await ghlQueue.boss.findJobs(q.name, { data: { eventId } });
        if (jobs.length) await ghlQueue.boss.deleteJob(q.name, jobs.map((j) => j.id));
      }
    }
    await prisma.event.deleteMany({ where: { id: { in: eventIds } } });
    await prisma.contactMap.deleteMany({ where: { email } });
    await app.close();
    await Promise.all([gwQueue.stop({ graceful: false }), plexaiQueue.stop({ graceful: false }), ghlQueue.stop({ graceful: false })]);
    plexai.server.close();
    ghl.server.close();
    await disconnectPrisma();

    const ok = results.length > 0 && results.every((r) => r.ok);
    console.log('\nPhase 3 check: GHL signup -> PlexAi user -> GHL contact tagged (local, mocked APIs)\n');
    for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.check.padEnd(44)} ${r.detail}`);
    console.log(ok ? '\nRESULT: PASS\n' : '\nRESULT: FAIL\n');
    process.exitCode = ok ? 0 : 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
