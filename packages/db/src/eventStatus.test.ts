import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { disconnectPrisma, getPrisma, prismaEventStatusStore } from './index.js';

describe.skipIf(!process.env.DATABASE_URL)('Event status store (against Postgres)', () => {
  const prisma = getPrisma();
  const store = prismaEventStatusStore(prisma);
  const ids: string[] = [];
  const newEvent = async () => {
    const e = await prisma.event.create({ data: { externalId: `test:status:${randomUUID()}`, source: 'test', type: 'test', payload: {} } });
    ids.push(e.id);
    return e.id;
  };
  const get = (id: string) => prisma.event.findUniqueOrThrow({ where: { id }, select: { status: true, attempts: true, lastError: true } });

  afterAll(async () => {
    await prisma.event.deleteMany({ where: { id: { in: ids } } });
    await disconnectPrisma();
  });

  it('pending -> processing -> retry -> done, counting attempts and keeping the last error', async () => {
    const id = await newEvent();
    await store.markProcessing(id);
    await store.recordFailure(id, 'boom', false);
    expect(await get(id)).toEqual({ status: 'processing', attempts: 1, lastError: 'boom' });
    await store.markProcessing(id);
    await store.markDone(id);
    expect(await get(id)).toEqual({ status: 'done', attempts: 2, lastError: 'boom' });
  });

  it('keeps failed sticky: later jobs for the same event do not hide it', async () => {
    const id = await newEvent();
    await store.markProcessing(id);
    await store.recordFailure(id, 'gave up', true);
    await store.markProcessing(id);
    await store.markDone(id);
    await store.recordFailure(id, 'other', false);
    expect(await get(id)).toEqual({ status: 'failed', attempts: 1, lastError: 'gave up' });
  });

  it('ignores unknown event ids', async () => {
    await expect(store.markProcessing(randomUUID())).resolves.toBeUndefined();
  });
});
