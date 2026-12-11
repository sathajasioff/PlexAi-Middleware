// Phase 5 "Done when" check (docs/ROADMAP.md), LOCAL rehearsal, on the Phase 7 design (polling):
//   PlexAi API turned off -> retries -> alert; turned back on -> recovery.
//
// Real Postgres, Redis/BullMQ, scheduler (GHL poller + outbox relay), plexai-sync, ghl-sync and
// notification job code, with the real retry policy (10 s, 20 s, ... backoff) and the default
// warning threshold (3rd failed attempt). PlexAi, GHL and the Slack incoming webhook are local mock
// servers. "Turned off" means the PlexAi port refuses connections. Takes about 2 minutes because the
// retry delays are real. Only the GHL poller runs here, so the alerts are about the signup job.
//
// Also proves the other half of "mark events failed": a request PlexAi rejects (400) is not
// retried, its Event is marked failed at once, and a critical alert goes out without personal data.
//
// Alert throttling is set to 1 s here so the check can be re-run back to back (default 600 s).
//
// Run: npm run check:phase5   (needs local Postgres + Redis and migrations; stop `npm run dev` first)
import { randomUUID } from 'node:crypto';
import { disconnectPrisma, getPrisma } from '@plexai-mw/db';
import { DEFAULT_WARN_AFTER_ATTEMPTS } from '@plexai-mw/queue';
import { GhlFeed, PlexaiFeed, checkLogger, cleanup, closeServer, ghlContactsApi, listen, mockServer, report, resetPollerCursors, startStack, waitFor, type Stack } from './lib/harness.js';

const log = checkLogger('phase5-check', 'silent');
const { record, progress, print } = report('Phase 5 check: PlexAi off -> retries -> alert; back on -> recovery (local, polling, mocked APIs)', 42);
const tag = randomUUID().slice(0, 8);

const forms = new GhlFeed(tag);
const users = new PlexaiFeed(tag);
const plexai = mockServer(({ method, path, body }) => {
  if (method === 'POST' && path === '/users' && String(body?.email).includes('+invalid'))
    return { status: 400, body: { error: { code: 'invalid_request', message: `email ${body.email} is not allowed` } } };
  return undefined;
}, users.handler);
const ghl = mockServer(forms.handler, ghlContactsApi);
const slack = mockServer(() => ({ status: 200, body: 'ok' }));
const slackTexts = () => slack.hits.map((h) => String(h.body?.text ?? ''));
const alertFor = (eventId: string, marker: string) => slackTexts().find((t) => t.includes(eventId) && t.includes(marker));

async function main() {
  const prisma = getPrisma();
  const restoreCursors = await resetPollerCursors(prisma);
  // Reserve a port for PlexAi, then turn it off: connections are refused until it is turned on.
  const plexaiPort = await listen(plexai.server);
  await closeServer(plexai.server);
  const ghlPort = await listen(ghl.server);
  const slackUrl = `http://127.0.0.1:${await listen(slack.server)}/services/T0/B0/check`;
  const emails: string[] = [];
  let stack: Stack | undefined;

  const signup = async (email: string) => {
    emails.push(email);
    const subId = forms.submit({ contactId: `c_form_${randomUUID().slice(0, 8)}`, email, name: 'Phase Five', plan: '1_year', language: 'en' });
    const e = await waitFor(() => prisma.event.findUnique({ where: { externalId: `ghl:submission:${subId}` } }), 15_000);
    if (!e) throw new Error('the GHL poller did not pick up the submission');
    return e.id;
  };
  const event = (id: string) => prisma.event.findUniqueOrThrow({ where: { id }, select: { status: true, attempts: true, lastError: true } });

  try {
    stack = await startStack({
      tag,
      log,
      urls: { ghl: `http://127.0.0.1:${ghlPort}`, plexai: `http://127.0.0.1:${plexaiPort}`, slack: slackUrl },
      run: ['scheduler', 'plexai-sync', 'ghl-sync', 'notification'],
      pollers: ['ghl'],
      plexaiTimeoutMs: 3000,
    });

    // 1. PlexAi is off. A signup is polled from GHL; plexai.createUser fails and BullMQ retries it.
    const email = `phase5+${tag}@example.com`;
    const eventId = await signup(email);
    progress(`PlexAi is OFF; signup stored as Event ${eventId}, waiting for retries and the warning alert (~40 s)`);

    const warning = await waitFor(() => alertFor(eventId, 'is failing, still retrying'), 120_000, 500);
    const during = await event(eventId);
    record('PlexAi off: job retried', during.attempts >= DEFAULT_WARN_AFTER_ATTEMPTS && during.status === 'processing', `status ${during.status}, ${during.attempts} attempts`);
    record('PlexAi off: Event keeps the last error', /plexai POST \/users failed \(network\)/i.test(during.lastError ?? ''), during.lastError ?? 'none');
    record('alert: Slack warning while retrying', Boolean(warning), warning ? warning.split('\n')[0]! : 'no warning alert');

    // 2. PlexAi comes back. The next retry succeeds: Event done, user created, recovery alert.
    await listen(plexai.server, plexaiPort);
    progress('PlexAi is ON again; waiting for the next retry and the recovery alert (~1 min)');
    const recovered = await waitFor(() => alertFor(eventId, 'recovered'), 180_000, 500);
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
    const badEmail = `phase5+invalid-${tag}@example.com`;
    const badId = await signup(badEmail);
    const critical = await waitFor(() => alertFor(badId, 'will not be retried'), 30_000, 500);
    await new Promise((r) => setTimeout(r, 12_000)); // longer than the first retry delay
    const bad = await event(badId);
    const badCalls = plexai.hits.filter((h) => h.body?.email === badEmail).length;
    record('PlexAi 400: Event failed, no retries', bad.status === 'failed' && badCalls === 1, `status ${bad.status}, ${badCalls} PlexAi call(s)`);
    record('alert: Slack critical for failed event', Boolean(critical), critical ? critical.split('\n')[0]! : 'no critical alert');

    // 4. Alerts and stored errors carry no personal data.
    const leaked = [...slackTexts(), during.lastError ?? '', bad.lastError ?? ''].some((t) => emails.some((e) => t.includes(e)));
    record('no email addresses in alerts or errors', !leaked && (bad.lastError ?? '').includes('[email]'), bad.lastError ?? '');
  } finally {
    await stack?.stop();
    await cleanup(prisma, tag, emails);
    await restoreCursors();
    for (const s of [plexai.server, ghl.server, slack.server]) await closeServer(s);
    await disconnectPrisma();
    print();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
