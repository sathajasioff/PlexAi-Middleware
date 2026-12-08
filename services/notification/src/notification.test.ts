import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '@plexai-mw/logger';
import type { JobContext } from '@plexai-mw/queue';
import { EmailChannel, formatEmail, type MailTransport } from './channels/email.js';
import { SlackChannel, formatSlack } from './channels/slack.js';
import type { Alert, AlertChannel } from './channels/types.js';
import { sendAlert } from './jobs/sendAlert.js';

const ctx: JobContext = {
  jobId: 'j1',
  queue: 'notification.sendAlert',
  retryCount: 0,
  signal: new AbortController().signal,
  log: createLogger('notification-test', { level: 'silent' }),
};
const alert = (severity: Alert['severity'], extra: Partial<Alert> = {}): Alert => ({
  severity,
  title: 'plexai.createUser failed after all retries',
  message: 'ApiError: PlexAi POST /users failed (503): down',
  ...extra,
});
const SECRET_URL = 'https://hooks.slack.com/services/T000/B000/SECRETSECRET';

describe('slack channel', () => {
  it('formats severity, environment and event, and escapes mentions in text', () => {
    const { text } = formatSlack(alert('critical', { eventId: 'e1', message: 'bad <!channel> & co' }), { environment: 'staging' });
    expect(text).toContain(':rotating_light: *[CRITICAL] (staging) plexai.createUser failed after all retries*');
    expect(text).toContain('bad &lt;!channel&gt; &amp; co');
    expect(text).toContain('Event: `e1`');
  });

  it('posts JSON to the webhook and never puts the URL in errors', async () => {
    const fetch = vi.fn(async () => new Response('ok', { status: 200 }));
    await new SlackChannel(SECRET_URL, { fetch }).send(alert('info'), {});
    expect(fetch).toHaveBeenCalledWith(SECRET_URL, expect.objectContaining({ method: 'POST' }));

    const failing = new SlackChannel(SECRET_URL, { fetch: async () => new Response('no', { status: 500 }) });
    const err = await failing.send(alert('info'), {}).catch((e: Error) => e);
    expect(err).toMatchObject({ status: 500, retryable: true });
    expect(String((err as Error).message)).not.toContain('SECRET');

    const down = new SlackChannel(SECRET_URL, { fetch: async () => Promise.reject(new Error(`connect ${SECRET_URL}`)) });
    const netErr = await down.send(alert('info'), {}).catch((e: Error) => e);
    expect((netErr as Error).message).not.toContain('SECRET');
  });
});

describe('email channel', () => {
  it('builds a one-line subject and sends to the configured address', async () => {
    const sent: unknown[] = [];
    const transport: MailTransport = { sendMail: async (m) => sent.push(m) };
    await new EmailChannel(transport, 'from@x.test', 'ops@x.test').send(alert('critical', { title: 'a\nb', eventId: 'e1' }), { environment: 'prod' });
    expect(sent).toEqual([
      expect.objectContaining({ from: 'from@x.test', to: 'ops@x.test', subject: '[PlexAi Middleware prod] CRITICAL: a b', text: expect.stringContaining('Event: e1') }),
    ]);
    expect(formatEmail(alert('warning'), {}).subject).toBe('[PlexAi Middleware] WARNING: plexai.createUser failed after all retries');
  });
});

describe('sendAlert routing', () => {
  const channel = (name: string, minSeverity: Alert['severity'], fail = false): AlertChannel & { got: Alert[] } => {
    const got: Alert[] = [];
    return {
      name,
      minSeverity,
      got,
      send: async (a) => {
        if (fail) throw new Error(`${name} down`);
        got.push(a);
      },
    };
  };

  it('sends each alert only to channels that take its severity', async () => {
    const slack = channel('slack', 'info');
    const email = channel('email', 'critical');
    const deps = { channels: [slack, email], context: {} };
    await sendAlert(deps, alert('info'), ctx);
    await sendAlert(deps, alert('critical'), ctx);
    expect(slack.got.map((a) => a.severity)).toEqual(['info', 'critical']);
    expect(email.got.map((a) => a.severity)).toEqual(['critical']);
  });

  it('succeeds when one channel worked (no duplicate re-sends), throws when none did', async () => {
    const ok = channel('slack', 'info');
    await expect(sendAlert({ channels: [ok, channel('email', 'info', true)], context: {} }, alert('critical'), ctx)).resolves.toBeUndefined();
    await expect(
      sendAlert({ channels: [channel('slack', 'info', true), channel('email', 'info', true)], context: {} }, alert('critical'), ctx),
    ).rejects.toThrow(/not delivered: slack: Error: slack down; email: Error: email down/);
  });

  it('only logs when no channel is configured', async () => {
    await expect(sendAlert({ channels: [], context: {} }, alert('critical'), ctx)).resolves.toBeUndefined();
  });
});
