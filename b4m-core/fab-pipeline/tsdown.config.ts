import { defineConfig } from 'tsdown';

export default defineConfig({
  // atlasSearchIndex has its own entry so the database models reach it without the barrel's
  // storage, ingest and OpenSearch graph.
  entry: ['src/index.ts', 'src/ssrf.ts', 'src/dataLake/atlasSearchIndex.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  outDir: 'dist',
  clean: false,
});
