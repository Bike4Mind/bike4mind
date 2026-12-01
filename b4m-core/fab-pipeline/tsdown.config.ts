import { defineConfig } from 'tsdown';

export default defineConfig({
  // atlasSearchIndex and storage have their own entries so the database models and the API
  // request path reach them without the barrel's ingest and OpenSearch graph.
  entry: ['src/index.ts', 'src/ssrf.ts', 'src/dataLake/atlasSearchIndex.ts', 'src/storage/index.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  outDir: 'dist',
  clean: false,
});
