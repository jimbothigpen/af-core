import { defineConfig, type Options } from 'tsup';

const external = [
  'better-sqlite3',
  'pg',
  'react',
  'react-dom',
  'react/jsx-runtime',
  'react-dom/server',
  'next',
  'next/navigation',
  'next/navigation.js',
];

const shared: Options = {
  format: ['esm'],
  target: 'node22',
  dts: true,
  sourcemap: true,
  splitting: false,
  treeshake: true,
  external,
};

const externalizeCoreUiPlugin = {
  name: 'externalize-core-ui',
  setup(build: { onResolve: (opts: { filter: RegExp }, cb: () => { path: string; external: boolean }) => void }) {
    build.onResolve({ filter: /^\.\.\/ui\/index\.js$/ }, () => ({
      path: '@agent-fabric/core/ui',
      external: true,
    }));
  },
};

const externalizeClientShellPlugin = {
  name: 'externalize-client-shell',
  setup(build: { onResolve: (opts: { filter: RegExp }, cb: () => { path: string; external: boolean }) => void }) {
    build.onResolve({ filter: /^\.\/index\.js$/ }, () => ({
      path: '@agent-fabric/core/next/shell-client',
      external: true,
    }));
  },
};

export default defineConfig([
  {
    ...shared,
    entry: {
      'db/index': 'src/db/index.ts',
      'config/index': 'src/config/index.ts',
      'config/env': 'src/config/envSubpath.ts',
      'config/schema': 'src/config/schema.ts',
      'next/config': 'src/next/config.ts',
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
      'secrets/token': 'src/secrets/token.ts',
      'a2a/index': 'src/a2a/index.ts',
      'protocol/index': 'src/protocol/index.ts',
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
    // `@agent-fabric/core/next/document` is server-safe; keep `@agent-fabric/core/ui`
    // external so `ThemeProvider` stays behind its `'use client'` module boundary.
    entry: {
      'next/document': 'src/next/document.tsx',
    },
    esbuildPlugins: [externalizeCoreUiPlugin],
  },
  {
    ...shared,
    // `@agent-fabric/core/ui` and `@agent-fabric/core/next` ship React client components
    // used by Next.js App Router. esbuild strips module-level directives, so
    // `scripts/add-use-client.mjs` re-adds the client boundary after tsup completes.
    entry: {
      'ui/index': 'src/ui/index.ts',
    },
  },
  {
    ...shared,
    // Keep `@agent-fabric/core/ui` external in `next/index` too so `ServiceShell`
    // shares the same `ThemeProvider` context as `ServiceDocument`.
    // `next/shell-client` is the same client shell under a name the server build
    // below can import: `next/index` itself resolves to that build on the server.
    entry: {
      'next/index': 'src/next/index.tsx',
      'next/shell-client': 'src/next/index.tsx',
    },
    esbuildPlugins: [externalizeCoreUiPlugin],
  },
  {
    ...shared,
    entry: {
      'next/server': 'src/next/server.tsx',
    },
    esbuildPlugins: [externalizeClientShellPlugin],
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
