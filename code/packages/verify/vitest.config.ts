import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // One test reads the template's OpenAPI route, which uses the template's `@/` alias.
    alias: [{ find: /^@\/(.*)$/, replacement: fileURLToPath(new URL('../../template/src/$1', import.meta.url)) }],
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    testTimeout: 20_000,
  },
});
