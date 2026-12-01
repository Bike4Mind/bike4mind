import { defineConfig } from 'tsdown';

export default defineConfig({
  // endUserId has its own entry so the database UserModel reaches it without the provider SDKs.
  entry: ['src/index.ts', 'src/backend.ts', 'src/modelSizing.ts', 'src/endUserId.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  outDir: 'dist',
  clean: false,
  noExternal: [/^@bike4mind\/local-models/],
});
