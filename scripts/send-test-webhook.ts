// Send a test webhook to a running gateway, signed with the secrets in .env.
//
//   npm run webhook:test -- ghl            # GHL form.submitted (X-Webhook-Secret)
//   npm run webhook:test -- plexai         # PlexAi user.registered (timestamped HMAC)
//   npm run webhook:test -- stripe         # Stripe checkout.session.completed (needs STRIPE_WEBHOOK_SECRET)
//   npm run webhook:test -- ghl --forged   # wrong secret: expect 401
//
// GATEWAY_URL defaults to http://localhost:4000.
import { randomUUID } from 'node:crypto';
import { signHmac } from '@plexai-mw/security';

const [source, flag] = process.argv.slice(2);
const forged = flag === '--forged';
const base = process.env.GATEWAY_URL ?? 'http://localhost:4000';
const secretOf = (name: string) => (forged ? 'forged-secret' : process.env[name] ?? '');
const ts = String(Math.floor(Date.now() / 1000));

function build(): { path: string; body: string; headers: Record<string, string> } {
  switch (source) {
    case 'ghl': {
      const body = JSON.stringify({
        type: 'form.submitted',
        contactId: `test_${randomUUID().slice(0, 8)}`,
        email: `test+${randomUUID().slice(0, 8)}@example.com`,
        name: 'Test Lead',
        phone: '+15145550000',
        selectedPlan: '6_months',
        language: 'fr',
      });
      return { path: '/webhooks/ghl', body, headers: { 'x-webhook-secret': secretOf('GHL_WEBHOOK_SECRET') } };
    }
    case 'plexai': {
      const body = JSON.stringify({
        id: `evt_test_${randomUUID()}`,
        type: 'user.registered',
        occurredAt: new Date().toISOString(),
        data: { userId: 'usr_test', email: `test+${randomUUID().slice(0, 8)}@example.com`, name: 'Test User', phone: null, language: 'en' },
      });
      const sig = signHmac(`${ts}.${body}`, secretOf('PLEXAI_WEBHOOK_SECRET'));
      return { path: '/webhooks/plexai', body, headers: { 'x-plexai-timestamp': ts, 'x-plexai-signature': `sha256=${sig}` } };
    }
    case 'stripe': {
      const body = JSON.stringify({
        id: `evt_test${randomUUID().replace(/-/g, '')}`,
        object: 'event',
        type: 'checkout.session.completed',
        data: { object: { id: 'cs_test', payment_status: 'paid' } },
      });
      const sig = signHmac(`${ts}.${body}`, secretOf('STRIPE_WEBHOOK_SECRET'));
      return { path: '/webhooks/payments', body, headers: { 'stripe-signature': `t=${ts},v1=${sig}` } };
    }
    default:
      console.error('usage: npm run webhook:test -- <ghl|plexai|stripe> [--forged]');
      process.exit(2);
  }
}

async function main() {
  const { path, body, headers } = build();
  const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
  console.log(`${source}${forged ? ' (forged)' : ''} -> ${res.status} ${await res.text()}`);
}

main().catch((err) => {
  console.error(`request failed: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
