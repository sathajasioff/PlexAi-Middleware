import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { ContactConflictError, disconnectPrisma, findContactByEmail, getPrisma, linkContact } from './index.js';

describe.skipIf(!process.env.DATABASE_URL)('ContactMap (against Postgres)', () => {
  const prisma = getPrisma();
  const emails: string[] = [];
  const email = () => {
    const e = `map+${randomUUID()}@example.com`;
    emails.push(e);
    return e;
  };

  afterAll(async () => {
    await prisma.contactMap.deleteMany({ where: { email: { in: emails } } });
    await disconnectPrisma();
  });

  it('creates, then fills in missing ids without duplicating', async () => {
    const e = email();
    const a = await linkContact(prisma, { email: e.toUpperCase(), ghlContactId: `c_${e}` });
    const b = await linkContact(prisma, { email: e, plexaiUserId: `u_${e}` });
    const c = await linkContact(prisma, { email: e, plexaiUserId: `u_${e}`, ghlContactId: `c_${e}` });
    expect(b.id).toBe(a.id);
    expect(c).toMatchObject({ id: a.id, email: e, plexaiUserId: `u_${e}`, ghlContactId: `c_${e}` });
    expect(await findContactByEmail(prisma, ` ${e.toUpperCase()} `)).toMatchObject({ id: a.id });
  });

  it('refuses to relink an id to a different person', async () => {
    const e1 = email();
    const e2 = email();
    await linkContact(prisma, { email: e1, plexaiUserId: `u_${e1}` });
    await expect(linkContact(prisma, { email: e2, plexaiUserId: `u_${e1}` })).rejects.toBeInstanceOf(ContactConflictError);
    await expect(linkContact(prisma, { email: e1, plexaiUserId: 'u_other' })).rejects.toBeInstanceOf(ContactConflictError);
  });
});
