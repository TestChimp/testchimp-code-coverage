import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: { index: 'src/index.ts' },
    format: ['esm', 'cjs'],
    dts: true,
    shims: true,
    clean: true,
    target: 'node18',
    sourcemap: true,
    external: ['web-tree-sitter'],
  },
  {
    entry: { cli: 'src/cli.ts' },
    format: ['esm'],
    dts: false,
    shims: true,
    clean: false,
    target: 'node18',
    sourcemap: true,
    external: ['web-tree-sitter'],
  },
]);
