import { defineConfig } from 'tsdown';

export default defineConfig({
  // endUserId, modelDataProviders, resolveDeprecatedModel and PipelineTimer have their own entries so the database
  // UserModel, its connect, the API rate limiter and the chat route reach them without the provider SDKs.
  entry: [
    'src/index.ts',
    'src/backend.ts',
    'src/modelSizing.ts',
    'src/endUserId.ts',
    'src/anthropicApiVersion.ts',
    'src/modelDataProviders.ts',
    'src/resolveDeprecatedModel.ts',
    'src/PipelineTimer.ts',
    'src/bedrockBackend/pdfTokenEstimate.ts',
  ],
  format: ['esm', 'cjs'],
  dts: true,
  outDir: 'dist',
  clean: false,
  noExternal: [/^@bike4mind\/local-models/],
});
