import { describe, expect, it } from 'vitest';
import { ApiError, GhlClient, GHL_API_VERSION, PlexaiClient, retryAfterMs, STRIPE_API_VERSION, StripeClient, stripeId, type FetchLike } from './index.js';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

/** A fake fetch that answers from a queue of responses and records every call. */
function fakeFetch(...responses: Array<Response | (() => never)>) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({
      url,
      method: init.method ?? 'GET',
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(init.body as string) : undefined,
    });
    const next = responses.shift();
    if (!next) throw new Error('unexpected request');
    if (typeof next === 'function') next();
    return next as Response;
  };
  return { fetch, calls };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const noSleep = { sleep: async () => undefined };

describe('PlexaiClient', () => {
  const make = (fetch: FetchLike) =>
    new PlexaiClient({ baseUrl: 'https://plexai.test/api/v1', apiKey: 'pk_secret', fetch, ...noSleep });

  it('POST /users with bearer auth and Idempotency-Key, nullish fields dropped', async () => {
    const f = fakeFetch(json(201, { id: 'usr_1', email: 'a@b.co', status: 'pending_payment' }));
    const user = await make(f.fetch).createUser(
      { email: 'a@b.co', name: 'A', phone: null, language: 'fr' },
      { idempotencyKey: 'evt-1' },
    );
    expect(user).toEqual({ id: 'usr_1', status: 'pending_payment', created: true });
    expect(f.calls[0]).toMatchObject({
      url: 'https://plexai.test/api/v1/users',
      method: 'POST',
      body: { email: 'a@b.co', name: 'A', language: 'fr' },
    });
    expect(f.calls[0].headers).toMatchObject({ Authorization: 'Bearer pk_secret', 'Idempotency-Key': 'evt-1' });
  });

  it('409 user_exists with an id returns the existing user', async () => {
    const f = fakeFetch(json(409, { error: { code: 'user_exists', message: 'taken' }, id: 'usr_9' }));
    expect(await make(f.fetch).createUser({ email: 'a@b.co', name: 'A', language: 'en' })).toEqual({
      id: 'usr_9',
      created: false,
    });
  });

  it('409 without an id falls back to GET /users?email=', async () => {
    const f = fakeFetch(
      json(409, { error: { code: 'user_exists', message: 'taken' } }),
      json(200, { id: 'usr_9', email: 'a@b.co', status: 'active' }),
    );
    expect(await make(f.fetch).createUser({ email: 'a@b.co', name: 'A', language: 'en' })).toEqual({
      id: 'usr_9',
      status: 'active',
      created: false,
    });
    expect(f.calls[1].url).toBe('https://plexai.test/api/v1/users?email=a%40b.co');
  });

  it('findUserByEmail returns null on 404', async () => {
    const f = fakeFetch(json(404, { error: { code: 'not_found', message: 'no' } }));
    expect(await make(f.fetch).findUserByEmail('x@y.co')).toBeNull();
  });

  it('maps errors: 5xx retryable, 4xx not, with code and message but no secrets', async () => {
    const f = fakeFetch(json(503, { error: { code: 'down', message: 'maintenance' } }), json(422, { error: { code: 'bad', message: 'nope' } }));
    const c = make(f.fetch);
    const e1 = await c.updateStatus('usr_1', 'suspend').catch((e) => e);
    expect(e1).toBeInstanceOf(ApiError);
    expect(e1).toMatchObject({ status: 503, retryable: true, code: 'down' });
    const e2 = await c.updateStatus('usr_1', 'suspend').catch((e) => e);
    expect(e2).toMatchObject({ status: 422, retryable: false, code: 'bad' });
    expect(String(e2.message)).not.toContain('pk_secret');
    expect(f.calls[0]).toMatchObject({ method: 'PATCH', url: 'https://plexai.test/api/v1/users/usr_1/status', body: { action: 'suspend' } });
  });

  it('a network error or timeout is retryable with status 0', async () => {
    const f = fakeFetch(() => {
      throw new TypeError('fetch failed');
    });
    const err = await make(f.fetch).activatePlan('usr_1', { plan: '1_year', startsAt: 'a', endsAt: 'b', subscriptionId: 's' }).catch((e) => e);
    expect(err).toMatchObject({ status: 0, retryable: true });
  });

  it('times out a slow request', async () => {
    const slow: FetchLike = (_url, init) =>
      new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted'))));
    const c = new PlexaiClient({ baseUrl: 'https://plexai.test', apiKey: 'k', fetch: slow, timeoutMs: 20 });
    expect(await c.findUserByEmail('a@b.co').catch((e) => e)).toMatchObject({ status: 0, retryable: true, message: expect.stringContaining('timeout') });
  });
});

describe('GhlClient', () => {
  const make = (fetch: FetchLike, extra: Partial<ConstructorParameters<typeof GhlClient>[0]> = {}) =>
    new GhlClient({ baseUrl: 'https://ghl.test', locationId: 'loc_1', token: () => 'pit_secret', fetch, ...noSleep, ...extra });

  it('upserts a contact with Version header and location id', async () => {
    const f = fakeFetch(json(200, { new: true, contact: { id: 'c_1' } }));
    expect(await make(f.fetch).upsertContact({ email: 'a@b.co', name: 'A', phone: null })).toEqual({ id: 'c_1', isNew: true });
    expect(f.calls[0]).toMatchObject({ url: 'https://ghl.test/contacts/upsert', method: 'POST', body: { locationId: 'loc_1', email: 'a@b.co', name: 'A' } });
    expect(f.calls[0].headers).toMatchObject({ Authorization: 'Bearer pit_secret', Version: GHL_API_VERSION });
  });

  it('adds and removes tags, skipping empty lists', async () => {
    const f = fakeFetch(json(200, { tags: ['x'] }), json(200, { tags: [] }));
    const c = make(f.fetch);
    await c.addTags('c_1', ['x']);
    await c.removeTags('c_1', ['y']);
    await c.addTags('c_1', []);
    expect(f.calls.map((x) => [x.method, x.url, x.body])).toEqual([
      ['POST', 'https://ghl.test/contacts/c_1/tags', { tags: ['x'] }],
      ['DELETE', 'https://ghl.test/contacts/c_1/tags', { tags: ['y'] }],
    ]);
  });

  it('sends custom fields as key/field_value', async () => {
    const f = fakeFetch(json(200, { contact: { id: 'c_1' } }));
    await make(f.fetch).updateCustomFields('c_1', { 'contact.plexai_plan': '1_year', plexai_status: null });
    expect(f.calls[0]).toMatchObject({
      method: 'PUT',
      url: 'https://ghl.test/contacts/c_1',
      body: { customFields: [{ key: 'plexai_plan', field_value: '1_year' }, { key: 'plexai_status', field_value: '' }] },
    });
  });

  it('retries a 429 after Retry-After, then succeeds', async () => {
    const waits: number[] = [];
    const f = fakeFetch(json(429, { message: 'Too many' }, { 'retry-after': '2' }), json(200, { tags: [] }));
    let taken = 0;
    const c = make(f.fetch, {
      sleep: async (ms) => void waits.push(ms),
      beforeRequest: async () => void taken++,
    });
    await c.addTags('c_1', ['x']);
    expect(waits).toEqual([2000]);
    expect(taken).toBe(2); // the rate limiter is consulted before every attempt
  });

  it('gives up on 429 after max retries with a retryable error', async () => {
    const f = fakeFetch(json(429, {}), json(429, {}), json(429, { message: 'Too many' }));
    const err = await make(f.fetch).addTags('c_1', ['x']).catch((e) => e);
    expect(err).toMatchObject({ status: 429, retryable: true });
    expect(f.calls).toHaveLength(3);
  });

  it('leaves a long Retry-After to the job backoff', async () => {
    const f = fakeFetch(json(429, {}, { 'retry-after': '3600' }));
    expect(await make(f.fetch).addTags('c_1', ['x']).catch((e) => e)).toMatchObject({ status: 429, retryable: true });
    expect(f.calls).toHaveLength(1);
  });

  it('upserts an opportunity in a stage', async () => {
    const f = fakeFetch(json(200, { new: false, opportunity: { id: 'o_1' } }));
    expect(await make(f.fetch).upsertOpportunity({ pipelineId: 'p', stageId: 's', contactId: 'c', name: 'n' })).toEqual({ id: 'o_1' });
    expect(f.calls[0].body).toEqual({ locationId: 'loc_1', pipelineId: 'p', pipelineStageId: 's', contactId: 'c', name: 'n', status: 'open' });
  });
});

describe('retryAfterMs', () => {
  it('parses seconds and HTTP dates', () => {
    expect(retryAfterMs('5')).toBe(5000);
    expect(retryAfterMs(new Date(10_000).toUTCString(), 4_000)).toBe(6000);
    expect(retryAfterMs(null)).toBeUndefined();
    expect(retryAfterMs('soon')).toBeUndefined();
  });
});

describe('ApiError', () => {
  it('keeps the response body out of enumerable (logged) properties', () => {
    const err = new ApiError('plexai', 'POST', '/users', 409, 'exists', false, 'user_exists', { email: 'pii@example.com' });
    expect(err.body).toEqual({ email: 'pii@example.com' });
    expect(JSON.stringify({ ...err })).not.toContain('pii@example.com');
  });
});

describe('StripeClient', () => {
  it('re-fetches a checkout session with line items, pinned API version and secret key', async () => {
    const f = fakeFetch(json(200, { id: 'cs_1', object: 'checkout.session' }));
    const c = new StripeClient({ secretKey: 'sk_test_x', fetch: f.fetch, ...noSleep });
    expect(await c.getCheckoutSession('cs_1')).toMatchObject({ id: 'cs_1' });
    expect(f.calls[0].url).toBe('https://api.stripe.com/v1/checkout/sessions/cs_1?expand%5B%5D=line_items');
    expect(f.calls[0].headers).toMatchObject({ Authorization: 'Bearer sk_test_x', 'Stripe-Version': STRIPE_API_VERSION });
  });

  it('stripeId reads expanded and unexpanded fields', () => {
    expect(stripeId('pi_1')).toBe('pi_1');
    expect(stripeId({ id: 'pi_2' })).toBe('pi_2');
    expect(stripeId(null)).toBeNull();
  });
});

describe('polling endpoints', () => {
  const user = (id: string, updatedAt: string) => ({ id, email: `${id}@b.co`, createdAt: '2026-12-01T00:00:00Z', updatedAt });

  it('PlexAi: GET /users?updated_since= follows nextCursor and validates each user', async () => {
    const f = fakeFetch(
      json(200, { data: [user('u1', '2026-12-10T10:00:00Z')], nextCursor: 'c2' }),
      json(200, { data: [user('u2', '2026-12-10T11:00:00Z')], nextCursor: null }),
    );
    const plexai = new PlexaiClient({ baseUrl: 'https://plexai.test/api/v1', apiKey: 'k', fetch: f.fetch, ...noSleep });
    const users = await plexai.listUsersUpdatedSince(new Date('2026-12-10T09:58:00Z'), { pageSize: 1 });
    expect(users.map((u) => u.id)).toEqual(['u1', 'u2']);
    expect(f.calls[0].url).toBe('https://plexai.test/api/v1/users?updated_since=2026-12-10T09%3A58%3A00.000Z&limit=1');
    expect(f.calls[1].url).toContain('cursor=c2');
  });

  it('PlexAi: an unexpected response shape is a non-retryable error naming fields, never values', async () => {
    const f = fakeFetch(json(200, { data: [{ id: 'u1', email: 'secret@b.co' }] }));
    const plexai = new PlexaiClient({ baseUrl: 'https://plexai.test', apiKey: 'k', fetch: f.fetch, ...noSleep });
    const err = await plexai.listUsersUpdatedSince(new Date()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ retryable: false, code: 'invalid_response' });
    expect((err as Error).message).toContain('data.0.createdAt');
    expect((err as Error).message).not.toContain('secret@b.co');
  });

  it('Stripe: lists events by type since a time, all pages, returned oldest first', async () => {
    const evt = (id: string, created: number) => ({ id, type: 'invoice.paid', created, data: { object: { id: `in_${id}` } } });
    const f = fakeFetch(
      json(200, { data: [evt('evt_3', 30), evt('evt_2', 20)], has_more: true }),
      json(200, { data: [evt('evt_1', 10)], has_more: false }),
    );
    const stripe = new StripeClient({ secretKey: 'sk_test', baseUrl: 'https://stripe.test/v1', fetch: f.fetch, ...noSleep });
    const events = await stripe.listEventsSince(['invoice.paid', 'charge.refunded'], 5, { pageSize: 2 });
    expect(events.map((e) => e.id)).toEqual(['evt_1', 'evt_2', 'evt_3']);
    const first = new URL(f.calls[0].url);
    expect(first.searchParams.getAll('types[]')).toEqual(['invoice.paid', 'charge.refunded']);
    expect(first.searchParams.get('created[gte]')).toBe('5');
    expect(new URL(f.calls[1].url).searchParams.get('starting_after')).toBe('evt_2');
  });

  it('Stripe: refuses a partial list (it would drop the oldest events)', async () => {
    const f = fakeFetch(json(200, { data: [{ id: 'evt_9', type: 'invoice.paid', created: 9, data: { object: { id: 'in_9' } } }], has_more: true }));
    const stripe = new StripeClient({ secretKey: 'sk_test', baseUrl: 'https://stripe.test/v1', fetch: f.fetch, ...noSleep });
    await expect(stripe.listEventsSince(['invoice.paid'], 0, { maxPages: 1 })).rejects.toThrow(/refusing a partial list/);
  });

  it('GHL: lists form submissions by day range, all pages', async () => {
    const sub = (id: string) => ({ id, contactId: `c_${id}`, formId: 'f1', createdAt: '2026-12-10T10:00:00.000Z', email: `${id}@b.co`, others: {} });
    const f = fakeFetch(
      json(200, { submissions: [sub('s1')], meta: { nextPage: 2 } }),
      json(200, { submissions: [sub('s2')], meta: { nextPage: null } }),
    );
    const ghl = new GhlClient({ baseUrl: 'https://ghl.test', locationId: 'loc1', token: () => 't', fetch: f.fetch, ...noSleep });
    const subs = await ghl.listFormSubmissions({ from: new Date('2026-12-09T23:00:00Z'), to: new Date('2026-12-10T10:05:00Z'), formId: 'f1' });
    expect(subs.map((s) => s.id)).toEqual(['s1', 's2']);
    const q = new URL(f.calls[0].url).searchParams;
    expect(Object.fromEntries(q)).toMatchObject({ locationId: 'loc1', startAt: '2026-12-09', endAt: '2026-12-10', formId: 'f1', page: '1' });
    expect(new URL(f.calls[1].url).searchParams.get('page')).toBe('2');
  });
});
