import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger, forEvent, withLogContext } from './index.js';

function capture() {
  const lines: Record<string, unknown>[] = [];
  const destination = new Writable({
    write(chunk, _enc, cb) {
      lines.push(JSON.parse(chunk.toString()));
      cb();
    },
  });
  return { lines, logger: createLogger('test-svc', { level: 'debug', destination }) };
}

describe('logger', () => {
  it('writes JSON with service and level label', () => {
    const { lines, logger } = capture();
    logger.info('hello');
    expect(lines[0]).toMatchObject({ service: 'test-svc', level: 'info', msg: 'hello' });
  });

  it('adds eventId from context, across awaits and nested contexts', async () => {
    const { lines, logger } = capture();
    await withLogContext({ eventId: 'evt-1' }, async () => {
      await new Promise((r) => setTimeout(r, 1));
      logger.info('inside');
      await withLogContext({ jobId: 'job-1' }, async () => logger.info('nested'));
    });
    logger.info('outside');
    expect(lines[0]).toMatchObject({ eventId: 'evt-1', msg: 'inside' });
    expect(lines[1]).toMatchObject({ eventId: 'evt-1', jobId: 'job-1' });
    expect(lines[2]).not.toHaveProperty('eventId');
  });

  it('forEvent binds eventId on a child logger', () => {
    const { lines, logger } = capture();
    forEvent(logger, 'evt-2').info('x');
    expect(lines[0]).toMatchObject({ eventId: 'evt-2' });
  });

  it('redacts secrets', () => {
    const { lines, logger } = capture();
    logger.info({ apiKey: 'k', req: { headers: { authorization: 'Bearer t' } }, conn: { token: 't', locationId: 'loc' } }, 'call');
    const line = lines[0] as any;
    expect(line.apiKey).toBe('[REDACTED]');
    expect(line.req.headers.authorization).toBe('[REDACTED]');
    expect(line.conn.token).toBe('[REDACTED]');
    expect(line.conn.locationId).toBe('loc');
  });
});
