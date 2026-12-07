import { describe, expect, it } from 'vitest';
import {
  GHL_EVENT_TYPES,
  GhlEventSchema,
  JobSchemas,
  PAYMENT_EVENT_TYPES,
  PLEXAI_EVENT_TYPES,
  PaymentEventSchema,
  PlexaiEventSchema,
} from './index.js';

describe('event catalog matches docs/EVENTS.md', () => {
  it('lists every documented event type', () => {
    expect(PLEXAI_EVENT_TYPES.sort()).toEqual(
      ['plan.cancelled', 'plan.expired', 'plan.renewed', 'user.first_login', 'user.inactive', 'user.registered'].sort(),
    );
    expect(GHL_EVENT_TYPES).toEqual(['form.submitted']);
    expect(PAYMENT_EVENT_TYPES.sort()).toEqual(['payment.failed', 'payment.succeeded', 'refund.created'].sort());
  });
});

describe('PlexaiEventSchema', () => {
  const registered = {
    id: 'evt_1',
    type: 'user.registered',
    occurredAt: '2026-01-31T12:00:00Z',
    data: { userId: 'u1', email: '  Jane@Example.COM ', name: 'Jane', phone: null, language: 'fr' },
  };

  it('parses user.registered and normalizes email', () => {
    const e = PlexaiEventSchema.parse(registered);
    expect(e.type).toBe('user.registered');
    if (e.type === 'user.registered') expect(e.data.email).toBe('jane@example.com');
  });

  it('rejects unknown event types', () => {
    expect(PlexaiEventSchema.safeParse({ ...registered, type: 'user.deleted' }).success).toBe(false);
  });

  it('rejects an unknown plan and a language outside EN/FR', () => {
    const renewed = { id: 'e', type: 'plan.renewed', occurredAt: '2026-01-31T12:00:00Z', data: { userId: 'u', plan: '2_years', endsAt: '2027-01-31T00:00:00Z' } };
    expect(PlexaiEventSchema.safeParse(renewed).success).toBe(false);
    expect(PlexaiEventSchema.safeParse({ ...registered, data: { ...registered.data, language: 'de' } }).success).toBe(false);
  });

  it('requires the envelope id (used for idempotency)', () => {
    const { id: _id, ...noId } = registered;
    expect(PlexaiEventSchema.safeParse(noId).success).toBe(false);
  });
});

describe('GhlEventSchema', () => {
  it('parses form.submitted', () => {
    const e = GhlEventSchema.parse({
      type: 'form.submitted',
      contactId: 'c1',
      email: 'a@b.co',
      name: 'A',
      phone: '+15145550000',
      selectedPlan: '1_year',
      language: 'en',
    });
    expect(e.selectedPlan).toBe('1_year');
  });

  it('rejects a missing email', () => {
    expect(GhlEventSchema.safeParse({ type: 'form.submitted', contactId: 'c1', name: 'A', selectedPlan: '1_year', language: 'en' }).success).toBe(false);
  });
});

describe('PaymentEventSchema', () => {
  it('parses payment.succeeded and upper-cases currency', () => {
    const e = PaymentEventSchema.parse({
      type: 'payment.succeeded', provider: 'stripe', providerRef: 'pi_1', email: 'a@b.co', plan: '6_months', amount: 19900, currency: 'cad',
    });
    if (e.type === 'payment.succeeded') expect(e.currency).toBe('CAD');
  });

  it('rejects fractional amounts (minor units only)', () => {
    expect(PaymentEventSchema.safeParse({ type: 'refund.created', provider: 'stripe', providerRef: 're_1', amount: 10.5 }).success).toBe(false);
  });
});

describe('JobSchemas', () => {
  it('requires eventId to be a uuid on event-driven jobs', () => {
    expect(JobSchemas['billing.verifyPayment'].safeParse({ eventId: 'nope' }).success).toBe(false);
    expect(JobSchemas['billing.verifyPayment'].safeParse({ eventId: crypto.randomUUID() }).success).toBe(true);
  });

  it('defaults tag lists', () => {
    const job = JobSchemas['ghl.applyTags'].parse({ eventId: crypto.randomUUID(), email: 'a@b.co', add: ['paid'] });
    expect(job.remove).toEqual([]);
  });
});
