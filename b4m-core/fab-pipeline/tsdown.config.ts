import { defineConfig } from 'tsdown';

export default defineConfig({
  // atlasSearchIndex, storage and chunkTokenLimit have their own entries so the database models and the API
  // request path reach them without the barrel's ingest and OpenSearch graph; ssrfProtection so the
  // client-IP resolver reaches the address checks without the pinned fetch and its undici; pinnedFetchError so
  // callers can recognize the pinned fetch's errors before it has loaded.
  entry: [
    'src/index.ts',
    'src/ssrf.ts',
    'src/ssrfProtection.ts',
    'src/pinnedFetchError.ts',
    'src/dataLake/atlasSearchIndex.ts',
    'src/storage/index.ts',
    'src/chunkTokenLimit.ts',
  ],
  format: ['esm', 'cjs'],
  dts: true,
  outDir: 'dist',
  clean: false,
});
