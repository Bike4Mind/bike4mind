import { defineConfig } from 'tsdown';

export default defineConfig([
  {
    entry: ['src/index.ts', 'src/react.ts'],
    format: ['esm', 'cjs'],
    dts: true,
    outDir: 'dist',
    clean: false,
    external: ['react'],
  },
  {
    entry: { 'b4m-status-kit-conformance': 'src/bin.ts' },
    format: ['esm'],
    platform: 'node',
    target: 'node18',
    dts: false,
    outDir: 'dist',
    clean: false,
    banner: { js: '#!/usr/bin/env node' },
  },
]);
