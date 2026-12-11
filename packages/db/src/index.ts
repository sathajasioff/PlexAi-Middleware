import { PrismaClient } from '@prisma/client';

export * from '@prisma/client';

// One PrismaClient per process. Lazy, so importing this package never opens a connection.
// Kept on globalThis so tsx watch reloads don't leak connection pools.
const holder = globalThis as unknown as { __plexaiMwPrisma?: PrismaClient };

export function getPrisma(): PrismaClient {
  holder.__plexaiMwPrisma ??= new PrismaClient();
  return holder.__plexaiMwPrisma;
}

export async function disconnectPrisma(): Promise<void> {
  if (holder.__plexaiMwPrisma) {
    await holder.__plexaiMwPrisma.$disconnect();
    holder.__plexaiMwPrisma = undefined;
  }
}

export * from './contactMap.js';
export * from './eventStatus.js';
export * from './outbox.js';
