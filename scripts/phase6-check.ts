// Phase 6 "Done when" check (docs/ROADMAP.md), LOCAL rehearsal, on the Phase 7 design (polling):
//   any user's events can be found, failure reason seen, and retried from the dashboard.
//
// The dashboard is a thin UI over admin-api, so this drives admin-api over HTTP exactly as the
// dashboard does (same endpoints, Bearer session). Real Postgres, Redis/BullMQ, scheduler (GHL
// poller + outbox relay), plexai-sync and ghl-sync with monitoring; PlexAi and GHL are mock
// servers. PlexAi first rejects the signup (400: not retried automatically, event failed), then
// gets "fixed", and the admin's Retry completes it.
//
// Run: npm run check:phase6   (needs local Postgres + Redis and migrations; stop `npm run dev` first)
import { randomUUID } from 'node:crypto';
import { disconnectPrisma, getPrisma } from '@plexai-mw/db';
import { hashPassword } from '@plexai-mw/security';
import { loadAdminApiConfig } from '../services/admin-api/src/config.js';
import { buildServer as buildAdminApi } from '../services/admin-api/src/server.js';
import { GhlFeed, PlexaiFeed, checkLogger, cleanup, closeServer, ghlContactsApi, listen, mockServer, report, resetPollerCursors, startStack, waitFor, type Stack } from './lib/harness.js';

const adminConfig = loadAdminApiConfig();
const log = checkLogger('phase6-check', 'silent');
const { record, print } = report("Phase 6 check: find a user's events, see why one failed, retry it (local, admin-api over HTTP, polling, mocked APIs)", 46);
const tag = randomUUID().slice(0, 8);

let plexaiFixed = false;
const forms = new GhlFeed(tag);
const users = new PlexaiFeed(tag);
const plexai = mockServer(({ method, path }) => {
  if (method === 'POST' && path === '/users' && !plexaiFixed) return { status: 400, body: { error: { code: 'invalid_request', message: 'language not supported yet' } } };
  return undefined;
}, users.handler);
const ghl = mockServer(forms.handler, ghlContactsApi);

async function main() {
  const prisma = getPrisma();
  const restoreCursors = await resetPollerCursors(prisma);
  const [plexaiPort, ghlPort] = await Promise.all([listen(plexai.server), listen(ghl.server)]);
  const adminEmail = `phase6-admin+${tag}@example.com`;
  const adminPassword = randomUUID();
  const email = `phase6+${tag}@example.com`;
  const otherEmail = `someone-else+${tag}@example.com`;
  const contactId = `c_form_${tag}`;
  let stack: Stack | undefined;
  let adminApi: Awaited<ReturnType<typeof buildAdminApi>> | undefined;
  let token = '';

  try {
    stack = await startStack({
      tag,
      log,
      urls: { ghl: `http://127.0.0.1:${ghlPort}`, plexai: `http://127.0.0.1:${plexaiPort}` },
      run: ['scheduler', 'plexai-sync', 'ghl-sync'],
      pollers: ['ghl'],
    });
    // admin-api reads and retries jobs through a client on the same Redis prefix as the services.
    adminApi = await buildAdminApi({ config: adminConfig, prisma, queue: stack.queue, logger: log });
    const adminUrl = await adminApi.listen({ port: 0, host: '127.0.0.1' });
    await prisma.adminUser.create({ data: { email: adminEmail, passwordHash: await hashPassword(adminPassword) } });

    const admin = async <T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; json: T }> => {
      const res = await fetch(`${adminUrl}/api${path}`, {
        method,
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, json: (await res.json()) as T };
    };
    const signup = async (forEmail: string, ghlId: string) => {
      const subId = forms.submit({ contactId: ghlId, email: forEmail, name: 'Phase Six', plan: '1_year', language: 'fr' });
      const e = await waitFor(() => prisma.event.findUnique({ where: { externalId: `ghl:submission:${subId}` } }), 15_000);
      if (!e) throw new Error('the GHL poller did not pick up the submission');
      return e.id;
    };

    // A signup that PlexAi rejects, plus another user's signup that must not show up in the search.
    const eventId = await signup(email, contactId);
    const otherId = await signup(otherEmail, `c_other_${tag}`);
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
    record("find: events by the user's email", found.json.events.length === 1 && row?.status === 'failed', `${found.json.events.length} event(s): ${found.json.events.map((e) => `${e.type} ${e.status}`).join(', ')}`);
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
    const tookMs = Date.now() - clicked;
    const tagged = await waitFor(() => ghl.hits.find((h) => h.path === `/contacts/${contactId}/tags` && h.status === 201));
    const plexaiUserId = users.idFor(email);
    record('retry: event done, user created', Boolean(done) && plexai.hits.filter((h) => h.body?.email === email).length === callsBefore + 1, `status ${done?.status ?? 'not done'} ${(tookMs / 1000).toFixed(1)} s after the click, PlexAi user ${plexaiUserId}`);
    record('retry: flows on to GHL', Boolean(tagged), tagged ? `GHL tags on ${contactId}` : 'no tag call');
    const after = await admin<Detail>('GET', `/events/${eventId}`);
    // The GHL follow-up jobs may still be finishing; the retried job itself is completed.
    record('detail: job now completed, no retry offered', after.json.jobs.find((j) => j.queue === 'plexai.createUser')?.state === 'completed' && !after.json.canRetry, after.json.jobs.map((j) => `${j.queue} ${j.state}`).join(', '));
    const again = await admin('POST', `/events/${eventId}/retry`);
    record('retry: second click is a no-op', again.status === 409, `HTTP ${again.status}`);

    // 5. Once linked, the PlexAi user id finds the same events too.
    const byUserId = await admin<{ events: Row[] }>('GET', `/events?q=${plexaiUserId}`);
    record('find: by PlexAi user id', byUserId.json.events.some((e) => e.id === eventId), `${byUserId.json.events.length} event(s)`);

    // 6. Connections shows the GHL poller's last successful run.
    const { json: conn } = await admin<{ integrations: Array<{ key: string; poll: { lastSuccessAt: string | null } | null }> }>('GET', '/connections');
    const ghlPoll = conn.integrations.find((i) => i.key === 'ghl')?.poll;
    record('connections: GHL poller health shown', Boolean(ghlPoll?.lastSuccessAt), `last successful poll ${ghlPoll?.lastSuccessAt}`);
  } finally {
    await adminApi?.close();
    await stack?.stop();
    await cleanup(prisma, tag, [email, otherEmail]);
    await prisma.adminUser.deleteMany({ where: { email: adminEmail } });
    await restoreCursors();
    await Promise.all([closeServer(plexai.server), closeServer(ghl.server)]);
    await disconnectPrisma();
    print();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
