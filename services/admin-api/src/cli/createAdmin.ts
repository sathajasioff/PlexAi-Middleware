// Create an admin, or reset an existing admin's password:
//   npm run admin:create -- someone@example.com
// The password is read from the terminal without echo (or from stdin when piped). It is never
// accepted as a command-line argument, so it does not end up in shell history.
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { disconnectPrisma, getPrisma } from '@plexai-mw/db';
import { MIN_PASSWORD_LENGTH, hashPassword } from '@plexai-mw/security';

function ask(question: string, hidden: boolean): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
  if (hidden && process.stdin.isTTY) {
    const out = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
    out._writeToOutput = (s) => {
      if (s.startsWith(question)) out.output.write(question);
    };
  }
  return new Promise((resolve) =>
    rl.question(question, (answer) => {
      rl.close();
      if (hidden && process.stdin.isTTY) process.stdout.write('\n');
      resolve(answer);
    }),
  );
}

async function main() {
  const email = z.email().safeParse(process.argv[2]?.trim().toLowerCase());
  if (!email.success) throw new Error('usage: npm run admin:create -- <email>');
  const password = await ask('Password: ', true);
  if (password.length < MIN_PASSWORD_LENGTH) throw new Error(`password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  if (process.stdin.isTTY && (await ask('Repeat password: ', true)) !== password) throw new Error('passwords do not match');

  const prisma = getPrisma();
  const passwordHash = await hashPassword(password);
  const existing = await prisma.adminUser.findUnique({ where: { email: email.data } });
  await prisma.adminUser.upsert({ where: { email: email.data }, create: { email: email.data, passwordHash }, update: { passwordHash } });
  console.log(existing ? 'Password updated.' : 'Admin created.');
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => disconnectPrisma());
