import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    'providers/index': 'src/providers/index.ts',
    registry: 'src/registry.ts',
    specialists: 'src/specialists.ts',
    piiGuard: 'src/piiGuard.ts',
    'http/index': 'src/http/index.ts',
    'ui/index': 'src/ui/index.ts',
  },
  format: ['esm'],
  target: 'node22',
  dts: true,
  sourcemap: true,
  splitting: false,
  treeshake: true,
  external: [
    '@agent-fabric/core',
    '@agent-fabric/core/ai',
    '@agent-fabric/core/ops',
    '@agent-fabric/core/ui',
    'react',
    'react-dom',
    'react/jsx-runtime',
    '@huggingface/transformers',
  ],
});
