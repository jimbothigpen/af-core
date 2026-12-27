import { defineConfig, type Options } from 'tsup';

const external = ['better-sqlite3', 'pg', 'react', 'react-dom', 'react/jsx-runtime', 'react-dom/server'];

const shared: Options = {
  format: ['esm'],
  target: 'node22',
  dts: true,
  sourcemap: true,
  splitting: false,
  treeshake: true,
  external,
};

export default defineConfig([
  {
    ...shared,
    entry: {
      'db/index': 'src/db/index.ts',
      'config/index': 'src/config/index.ts',
      'config/schema': 'src/config/schema.ts',
      'contract/index': 'src/contract/index.ts',
      'auth/index': 'src/auth/index.ts',
      'mcp/index': 'src/mcp/index.ts',
      'ops/index': 'src/ops/index.ts',
      'ai/index': 'src/ai/index.ts',
      'agent/index': 'src/agent/index.ts',
      'icons/index': 'src/icons/index.ts',
      'net/index': 'src/net/index.ts',
      'cache/index': 'src/cache/index.ts',
      'storage/index': 'src/storage/index.ts',
      'otel/index': 'src/otel/index.ts',
      'testing/index': 'src/testing/index.ts',
      'secrets/index': 'src/secrets/index.ts',
    },
  },
  {
    ...shared,
    // `@agent-fabric/core/tailwind` is consumed by Tailwind/PostCSS configs, which are
    // commonly CommonJS (`tailwind.config.js` with `require`). Ship both module formats:
    // `dist/tailwind/index.{js,cjs}` + `index.{d.ts,d.cts}`.
    format: ['esm', 'cjs'],
    entry: {
      'tailwind/index': 'src/tailwind/index.ts',
    },
  },
  {
    ...shared,
    // `@agent-fabric/core/ui` ships React components used by Next.js App Router. esbuild
    // strips module-level directives, so `scripts/add-use-client.mjs` re-adds
    // the client boundary to the built entry after tsup completes.
    entry: {
      'ui/index': 'src/ui/index.ts',
    },
  },
  {
    ...shared,
    dts: false,
    banner: { js: '#!/usr/bin/env node' },
    entry: {
      'mcp/eventCli': 'src/mcp/eventCli.ts',
    },
  },
]);
