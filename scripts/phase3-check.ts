// Phase 3 "Done when" check (docs/ROADMAP.md), LOCAL rehearsal, on the Phase 7 design (polling):
//   GHL form signup -> PlexAi user created -> GHL contact tagged, end to end.
//
// Everything real except the external APIs: the scheduler's GHL poller fetches the submission,
// stores the Event and its job in one transaction (outbox), the relay sends it to Redis (BullMQ),
// plexai-sync and ghl-sync run their real job code with the real API clients and rate limiter.
// PlexAi and GHL are small mock HTTP servers that record what they receive, and fail once on
// purpose to prove retries (PlexAi 503 -> job retry; GHL 429 -> Retry-After honoured).
//
// Run: npm run check:phase3   (needs local Postgres + Redis and migrations; stop `npm run dev` first)
import { randomUUID } from 'node:crypto';
import { GHL_FIELDS, GHL_STAGES, GHL_TAGS } from '@plexai-mw/contracts';
import { disconnectPrisma, getPrisma } from '@plexai-mw/db';
import { GhlFeed, PlexaiFeed, checkLogger, cleanup, closeServer, ghlContactsApi, listen, mockServer, report, resetPollerCursors, sleep, startStack, waitFor, type Stack } from './lib/harness.js';

const log = checkLogger('phase3-check');
const { record, print } = report('Phase 3 check: GHL signup -> PlexAi user -> GHL contact tagged (local, polling, mocked APIs)');
const tag = randomUUID().slice(0, 8);

const forms = new GhlFeed(tag);
const users = new PlexaiFeed(tag);
let plexaiUserPosts = 0;
const plexai = mockServer(({ method, path }) => {
  // First POST /users fails: plexai.createUser must be retried by BullMQ.
  if (method === 'POST' && path === '/users' && ++plexaiUserPosts === 1) return { status: 503, body: { error: { code: 'unavailable', message: 'warming up' } } };
  return undefined;
}, users.handler);
let ghlTagPosts = 0;
const ghl = mockServer(forms.handler, ({ method, path }) => {
  // First tag call is rate-limited: the client waits Retry-After and tries again.
  if (method === 'POST' && /^\/contacts\/[^/]+\/tags$/.test(path) && ++ghlTagPosts === 1) return { status: 429, body: { message: 'Too many requests' }, headers: { 'retry-after': '1' } };
  return undefined;
}, ghlContactsApi);

async function main() {
  const prisma = getPrisma();
  const restoreCursors = await resetPollerCursors(prisma);
  const [plexaiPort, ghlPort] = await Promise.all([listen(plexai.server), listen(ghl.server)]);
  const email = `phase3+${tag}@example.com`;
  const contactId = `c_form_${tag}`;
  let stack: Stack | undefined;
  try {
    stack = await startStack({
      tag,
      log,
      urls: { ghl: `http://127.0.0.1:${ghlPort}`, plexai: `http://127.0.0.1:${plexaiPort}` },
      run: ['scheduler', 'plexai-sync', 'ghl-sync'],
    });

    // 1. A GHL form is submitted. Nobody calls the middleware: the GHL poller finds it.
    const subId = forms.submit({ contactId, email, name: 'Phase Three', phone: '+15145550000', plan: '1 year', language: 'fr' });
    const event = await waitFor(() => prisma.event.findUnique({ where: { externalId: `ghl:submission:${subId}` } }), 15_000);
    record('poller: GHL submission fetched + stored', event?.type === 'form.submitted', event ? `Event ${event.id} (${event.externalId})` : 'not fetched');

    // 2. plexai-sync creates the user. The first attempt gets a 503 and is retried by BullMQ.
    const created = await waitFor(() => users.idFor(email), 60_000);
    const posts = plexai.hits.filter((h) => h.method === 'POST' && h.path === '/users');
    record('plexai: user created (pending_payment)', Boolean(created), created ? `id ${created} after ${posts.length} attempts` : 'no user');
    record(
      'plexai: 503 retried with same Idempotency-Key',
      posts.length >= 2 && posts[0]!.status === 503 && posts.every((p) => p.idempotencyKey === event?.id && p.auth),
      posts.map((p) => p.status).join(' -> ') + ', key = event id',
    );

    // 3. ghl-sync tags the contact, sets custom fields and the pipeline stage.
    const tagged = await waitFor(() => ghl.hits.find((h) => h.method === 'POST' && h.path === `/contacts/${contactId}/tags` && h.status === 201));
    record('ghl: contact tagged "pending payment"', tagged?.body?.tags?.[0] === GHL_TAGS.pendingPayment, tagged ? `tags ${JSON.stringify(tagged.body.tags)}` : 'no tag call');
    const tagAttempts = ghl.hits.filter((h) => h.path === `/contacts/${contactId}/tags` && h.method === 'POST');
    record('ghl: 429 retried after Retry-After', tagAttempts[0]?.status === 429 && tagAttempts.at(-1)?.status === 201, tagAttempts.map((h) => h.status).join(' -> '));
    const fields = await waitFor(() => ghl.hits.find((h) => h.method === 'PUT' && h.path === `/contacts/${contactId}`));
    const userIdField = fields?.body?.customFields?.find((f: any) => f.key === GHL_FIELDS.plexaiUserId)?.field_value;
    record('ghl: custom field plexai_user_id set', userIdField === created, `plexai_user_id = ${userIdField}`);
    const opp = await waitFor(() => ghl.hits.find((h) => h.path === '/opportunities/upsert'));
    record('ghl: opportunity in "Pending Payment"', opp?.body?.pipelineStageId === `s_${GHL_STAGES.pendingPayment}` && opp?.body?.contactId === contactId, opp ? `stage ${opp.body.pipelineStageId}` : 'no call');
    record('ghl: every call authenticated + versioned', ghl.hits.every((h) => h.auth && h.version === '2021-07-28'), `${ghl.hits.length} calls`);

    // 4. ContactMap links the three ids.
    const link = await prisma.contactMap.findUnique({ where: { email } });
    record('ContactMap: email <-> PlexAi <-> GHL', link?.plexaiUserId === created && link?.ghlContactId === contactId, link ? `${link.plexaiUserId} <-> ${link.ghlContactId}` : 'no row');

    // 5. The poller keeps re-reading the same submission (overlap window): nothing new happens.
    const pollsBefore = ghl.hits.filter((h) => h.path === '/forms/submissions').length;
    const postsBefore = plexai.hits.filter((h) => h.method === 'POST').length;
    await sleep(3000);
    const polls = ghl.hits.filter((h) => h.path === '/forms/submissions').length - pollsBefore;
    const stored = await prisma.event.count({ where: { externalId: `ghl:submission:${subId}` } });
    record('dedupe: re-read submission ignored', polls >= 2 && stored === 1 && plexai.hits.filter((h) => h.method === 'POST').length === postsBefore, `${polls} more polls, 1 Event, no new PlexAi call`);

    // 6. The user logs in to PlexAi for the first time: the PlexAi poller turns it into an event
    //    and the same GHL contact is tagged. No signup event is invented for a user we created.
    users.update(created!, { firstLoginAt: new Date().toISOString(), lastLoginAt: new Date().toISOString() });
    const login = await waitFor(() => ghl.hits.find((h) => h.method === 'POST' && h.path === `/contacts/${contactId}/tags` && h.body?.tags?.[0] === GHL_TAGS.firstLogin), 20_000);
    record('plexai poller: first login -> same GHL contact', Boolean(login), login ? `tag "${GHL_TAGS.firstLogin}" on ${contactId}` : 'no tag call');
    const registered = await prisma.event.count({ where: { externalId: `plexai:registered:${created}` } });
    record('plexai poller: no "registered" for our signup', registered === 0, `${registered} user.registered events`);
  } finally {
    await stack?.stop();
    await cleanup(prisma, tag, [email]);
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
