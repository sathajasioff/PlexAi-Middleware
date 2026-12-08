// Phase 5 "Done when" check (docs/ROADMAP.md), LOCAL rehearsal:
//   PlexAi API turned off -> retries -> alert; turned back on -> recovery.
//
// Real gateway (HTTP), Postgres, pg-boss, plexai-sync, ghl-sync and notification job code, with
// the real retry policy (10 s, 20 s, ... backoff) and the default warning threshold (3rd failed
// attempt). PlexAi, GHL and the Slack incoming webhook are local mock servers. "Turned off" means
// the PlexAi port refuses connections. Takes about 2 minutes because the retry delays are real.
//
// Also proves the other half of "mark events failed": a request PlexAi rejects (400) is not
// retried, its Event is marked failed at once, and a critical alert goes out without personal data.
//
// Alert throttling is set to 1 s here so the check can be re-run back to back (default 600 s).
//
// Run: npm run check:phase5   (needs local Postgres + migrations, and the webhook secrets in .env)
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { GhlClient, PlexaiClient } from '@plexai-mw/clients';
import { GHL_STAGES } from '@plexai-mw/contracts';
import { disconnectPrisma, getPrisma, prismaEventStatusStore } from '@plexai-mw/db';
import { createLogger } from '@plexai-mw/logger';
import { ALL_QUEUES, DEFAULT_WARN_AFTER_ATTEMPTS, QueueClient, type MonitoringOptions } from '@plexai-mw/queue';
import { loadGatewayConfig } from '../services/gateway/src/config.js';
import { buildServer } from '../services/gateway/src/server.js';
import { TokenBucket } from '../services/ghl-sync/src/rateLimiter.js';
import { StageResolver } from '../services/ghl-sync/src/stages.js';
import { startGhlSync } from '../services/ghl-sync/src/worker.js';
import { SlackChannel } from '../services/notification/src/channels/slack.js';
import { startNotification } from '../services/notification/src/worker.js';
import { startPlexaiSync } from '../services/plexai-sync/src/worker.js';

const gatewayConfig = loadGatewayConfig();
const log = createLogger('phase5-check', { level: process.env.CHECK_LOG_LEVEL ?? 'silent' });

const results: Array<{ check: string; ok: boolean; detail: string }> = [];
const record = (check: string, ok: boolean, detail: string) => results.push({ check, ok, detail });
const progress = (msg: string) => console.log(`  … ${msg}`);

// --- mock servers -------------------------------------------------------------------------------

async function readJson(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : undefined;
}

type Reply = { status: number; body?: unknown };
function mockServer(handle: (method: string, path: string, body: any) => Reply) {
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

async function listen(server: Server, port = 0): Promise<number> {
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  return (server.address() as AddressInfo).port;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
}

const plexai = mockServer((method, path, body) => {
  if (method === 'POST' && path === '/users') {
    if (String(body?.email).includes('+invalid')) return { status: 400, body: { error: { code: 'invalid_request', message: `email ${body.email} is not allowed` } } };
    return { status: 201, body: { id: `usr_${randomUUID().slice(0, 8)}`, email: body.email, status: 'pending_payment' } };
  }
  return { status: 404, body: { error: { code: 'not_found', message: path } } };
});

const ghl = mockServer((method, path) => {
  if (method === 'POST' && /\/tags$/.test(path)) return { status: 201, body: { tags: [] } };
  if (method === 'PUT' && /^\/contacts\/[^/]+$/.test(path)) return { status: 200, body: { contact: {} } };
  if (method === 'POST' && path === '/contacts/upsert') return { status: 200, body: { new: true, contact: { id: `c_${randomUUID().slice(0, 8)}` } } };
  if (method === 'GET' && path === '/opportunities/pipelines')
    return { status: 200, body: { pipelines: [{ id: 'p_check', name: 'PlexAi', stages: [{ id: 's_pending', name: GHL_STAGES.pendingPayment }] }] } };
  if (method === 'POST' && path === '/opportunities/upsert') return { status: 200, body: { new: true, opportunity: { id: 'o_1' } } };
  return { status: 404, body: { message: path } };
});

const slack = mockServer(() => ({ status: 200, body: 'ok' }));
const slackTexts = () => slack.hits.map((h) => String(h.body?.text ?? ''));
const alertFor = (eventId: string, marker: string) => slackTexts().find((t) => t.includes(eventId) && t.includes(marker));

async function waitFor<T>(fn: () => T | undefined | Promise<T | undefined>, timeoutMs: number): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 500));
  }
  return undefined;
}

async function main() {
  const prisma = getPrisma();
  // Reserve a port for PlexAi, then turn it off: connections are refused until it is turned on.
  const plexaiPort = await listen(plexai.server);
  await close(plexai.server);
  const ghlUrl = `http://127.0.0.1:${await listen(ghl.server)}`;
  const slackUrl = `http://127.0.0.1:${await listen(slack.server)}/services/T0/B0/check`;

  // Workers monitor like production (see services/*/src/index.ts), with a 1 s alert throttle.
  const monitoring: MonitoringOptions = { events: prismaEventStatusStore(prisma), alerts: { throttleSeconds: 1 } };
  const conn = { connectionString: gatewayConfig.DATABASE_URL, logger: log };
  const gwQueue = new QueueClient(conn);
  const plexaiQueue = new QueueClient({ ...conn, monitoring });
  const ghlQueue = new QueueClient({ ...conn, monitoring });
  const notifyQueue = new QueueClient(conn);
  const queues = [gwQueue, plexaiQueue, ghlQueue, notifyQueue];
  await Promise.all(queues.map((q) => q.start(ALL_QUEUES)));

  const app = await buildServer({ config: gatewayConfig, prisma, queue: gwQueue, logger: log });
  const gatewayUrl = await app.listen({ port: 0, host: '127.0.0.1' });

  const poll = { pollingIntervalSeconds: 0.5 };
  const plexaiClient = new PlexaiClient({ baseUrl: `http://127.0.0.1:${plexaiPort}`, apiKey: 'check-key', timeoutMs: 3000 });
  const limiter = new TokenBucket({ capacity: 80, windowMs: 10_000 });
  const ghlClient = new GhlClient({ baseUrl: ghlUrl, locationId: 'loc_check', token: () => 'check-token', beforeRequest: () => limiter.take() });
  await startPlexaiSync({ prisma, queue: plexaiQueue, plexai: plexaiClient }, poll);
  await startGhlSync({ prisma, queue: ghlQueue, ghl: ghlClient, stages: new StageResolver(ghlClient, 'p_check') }, poll);
  await startNotification({ queue: notifyQueue, channels: [new SlackChannel(slackUrl)], context: { environment: 'phase5-check' } }, poll);

  const emails: string[] = [];
  const eventIds: string[] = [];
  const signup = async (email: string) => {
    emails.push(email);
    const body = JSON.stringify({ type: 'form.submitted', contactId: `c_form_${randomUUID().slice(0, 8)}`, email, name: 'Phase Five', selectedPlan: '1_year', language: 'en' });
    const res = await fetch(`${gatewayUrl}/webhooks/ghl`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-secret': gatewayConfig.GHL_WEBHOOK_SECRET },
      body,
    });
    const { eventId } = (await res.json()) as { eventId: string };
    eventIds.push(eventId);
    return eventId;
  };
  const event = (id: string) => prisma.event.findUniqueOrThrow({ where: { id }, select: { status: true, attempts: true, lastError: true } });

  try {
    // 1. PlexAi is off. A signup arrives; plexai.createUser fails and pg-boss retries it.
    const email = `phase5+${randomUUID().slice(0, 8)}@example.com`;
    const eventId = await signup(email);
    progress(`PlexAi is OFF; signup stored as Event ${eventId}, waiting for retries and the warning alert (~40 s)`);

    const warning = await waitFor(() => alertFor(eventId, 'is failing, still retrying'), 120_000);
    const during = await event(eventId);
    record('PlexAi off: job retried', during.attempts >= DEFAULT_WARN_AFTER_ATTEMPTS && during.status === 'processing', `status ${during.status}, ${during.attempts} attempts`);
    record('PlexAi off: Event keeps the last error', /plexai POST \/users failed \(network\)/i.test(during.lastError ?? ''), during.lastError ?? 'none');
    record('alert: Slack warning while retrying', Boolean(warning), warning ? warning.split('\n')[0]! : 'no warning alert');

    // 2. PlexAi comes back. The next retry succeeds: Event done, user created, recovery alert.
    await listen(plexai.server, plexaiPort);
    progress('PlexAi is ON again; waiting for the next retry and the recovery alert (~1 min)');
    const recovered = await waitFor(() => alertFor(eventId, 'recovered'), 180_000);
    const after = await waitFor(async () => {
      const e = await event(eventId);
      return e.status === 'done' ? e : undefined;
    }, 15_000);
    const created = plexai.hits.find((h) => h.method === 'POST' && h.body?.email === email && h.status === 201);
    record('PlexAi on: user created on a retry', Boolean(created), created ? `HTTP 201; Event attempts across all its jobs: ${after?.attempts ?? '?'}` : 'no successful call');
    record('PlexAi on: Event marked done', after?.status === 'done', `status ${after?.status ?? (await event(eventId)).status}`);
    record('alert: Slack recovery notice', Boolean(recovered), recovered ? recovered.split('\n')[0]! : 'no recovery alert');
    const tagged = await waitFor(() => ghl.hits.find((h) => h.method === 'POST' && /\/tags$/.test(h.path)), 30_000);
    record('recovery flows on to GHL', Boolean(tagged), tagged ? `GHL ${tagged.method} ${tagged.path}` : 'no GHL tag call');

    // 3. A request PlexAi rejects (400): not retried, Event failed at once, critical alert.
    const badEmail = `phase5+invalid-${randomUUID().slice(0, 8)}@example.com`;
    const badId = await signup(badEmail);
    const critical = await waitFor(() => alertFor(badId, 'will not be retried'), 30_000);
    await new Promise((r) => setTimeout(r, 12_000)); // longer than the first retry delay
    const bad = await event(badId);
    const badCalls = plexai.hits.filter((h) => h.body?.email === badEmail).length;
    record('PlexAi 400: Event failed, no retries', bad.status === 'failed' && badCalls === 1, `status ${bad.status}, ${badCalls} PlexAi call(s)`);
    record('alert: Slack critical for failed event', Boolean(critical), critical ? critical.split('\n')[0]! : 'no critical alert');

    // 4. Alerts and stored errors carry no personal data.
    const leaked = [...slackTexts(), during.lastError ?? '', bad.lastError ?? ''].some((t) => emails.some((e) => t.includes(e)));
    record('no email addresses in alerts or errors', !leaked && (bad.lastError ?? '').includes('[email]'), bad.lastError ?? '');
  } finally {
    for (const q of ALL_QUEUES) {
      for (const eventId of eventIds) {
        const jobs = await gwQueue.boss.findJobs(q.name, { data: { eventId } });
        if (jobs.length) await gwQueue.boss.deleteJob(q.name, jobs.map((j) => j.id));
      }
    }
    await prisma.event.deleteMany({ where: { id: { in: eventIds } } });
    await prisma.contactMap.deleteMany({ where: { email: { in: emails } } });
    await app.close();
    await Promise.all(queues.map((q) => q.stop({ graceful: false })));
    for (const s of [plexai.server, ghl.server, slack.server]) if (s.listening) await close(s);
    await disconnectPrisma();

    const ok = results.length > 0 && results.every((r) => r.ok);
    console.log('\nPhase 5 check: PlexAi off -> retries -> alert; back on -> recovery (local, mocked APIs)\n');
    for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.check.padEnd(40)} ${r.detail}`);
    console.log(ok ? '\nRESULT: PASS\n' : '\nRESULT: FAIL\n');
    process.exitCode = ok ? 0 : 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
