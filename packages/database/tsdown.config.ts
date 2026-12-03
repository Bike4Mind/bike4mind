import { defineConfig } from 'tsdown';

// Entries mirror the package.json exports map - keep the two in sync.
// ESM-only: the CJS interop chain breaks on db-core's default export
// (Node-mode __toESM makes `.default` the whole module.exports), and no CJS
// consumer exists - the package was ESM-only raw TS before this build step.
export default defineConfig({
  entry: [
    'src/index.ts',
    'src/models/auth/index.ts',
    'src/models/content/index.ts',
    'src/models/social/index.ts',
    'src/models/billing/index.ts',
    'src/utils/zeroCreditOperationalUsage.ts',
    'src/models/ai/index.ts',
    'src/models/infra/index.ts',
    'src/models/hearth/index.ts',
    // Every model file, for `./models/*`: a route that imports only the models it uses compiles
    // those instead of the whole domain.
    'src/models/**/*.ts',
    '!src/models/**/*.test.ts',
    '!src/models/**/__tests__/**',
    'src/priceCatalogBootstrap.ts',
    'src/utils/ability.ts',
    'src/utils/uniqueIndexes.ts',
    'src/mongoose.ts',
  ],
  format: ['esm'],
  dts: true,
  outDir: 'dist',
  clean: false,
});
