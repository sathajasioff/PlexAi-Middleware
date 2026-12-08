import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Load local .env (if any) so DB-backed integration tests can run; they skip without DATABASE_URL.
try {
  process.loadEnvFile('.env');
} catch {
  /* no .env: integration tests skip */
}

const pkg = (name: string) => fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    // Test against package sources, so tests don't need a prior build.
    alias: Object.fromEntries(
      ['config', 'logger', 'db', 'security', 'queue', 'contracts', 'clients'].map((n) => [`@plexai-mw/${n}`, pkg(n)]),
    ),
  },
  test: {
    include: ['packages/*/src/**/*.test.ts', 'services/*/src/**/*.test.ts'],
    testTimeout: 30_000,
  },
});
