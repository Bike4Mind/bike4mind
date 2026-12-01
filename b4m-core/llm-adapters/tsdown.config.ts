import { defineConfig } from 'tsdown';

export default defineConfig({
  // endUserId, modelDataProviders and resolveDeprecatedModel have their own entries so the database UserModel,
  // its connect and the API rate limiter reach them without the provider SDKs.
  entry: [
    'src/index.ts',
    'src/backend.ts',
    'src/modelSizing.ts',
    'src/endUserId.ts',
    'src/modelDataProviders.ts',
    'src/resolveDeprecatedModel.ts',
  ],
  format: ['esm', 'cjs'],
  dts: true,
  outDir: 'dist',
  clean: false,
  noExternal: [/^@bike4mind\/local-models/],
});
