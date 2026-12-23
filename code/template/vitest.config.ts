import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: [
      // Keep the template's `@/` path alias identical to tsconfig.
      { find: /^@\/(.*)$/, replacement: fileURLToPath(new URL('./src/$1', import.meta.url)) },
      // Test against `@agent-fabric/core` sources so `npm test` does not require a build.
      {
        find: /^@agent-fabric\/core\/(.*)$/,
        replacement: fileURLToPath(new URL('../packages/core/src/$1/index.ts', import.meta.url)),
      },
    ],
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    testTimeout: 20_000,
  },
});