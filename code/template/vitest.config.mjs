import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: [
      // Keep the template's `@/` path alias identical to tsconfig.
      { find: /^@\/(.*)$/, replacement: fileURLToPath(new URL('./src/$1', import.meta.url)) },
    ],
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // Many tests are CPU-bound (scrypt, TypeScript parsing, `next start`). One worker per core
    // on a busy host times them out; VITEST_MAX_WORKERS still overrides the cap.
    maxWorkers: Math.min(4, availableParallelism()),
    hookTimeout: 60_000,
    testTimeout: 60_000,
  },
});