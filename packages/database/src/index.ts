import mongoose from 'mongoose';
import mongooseLeanVirtuals from 'mongoose-lean-virtuals';

// Register mongoose-lean-virtuals globally for all schemas
// This enables .lean({ virtuals: true }) to include the default 'id' virtual getter
mongoose.plugin(mongooseLeanVirtuals);

export * from './models';
export * from './seeds/seedModelPrices';
export * from './seeds/generateModelPriceSeed';
export * from './seeds/seedModelCatalog';
export * from './seeds/generateModelCatalogSeed';
export * from './seeds/modelIdAliases';
export * from './seeds/seedSignupGrantPools';
export * from './seeds/runSeedOnce';
export * from './queries/fabFileSearchQuery';
export * from './queries/dataLakeLifecycleScope';
export * from './queries/collectionSearchQuery';
export * from '@bike4mind/db-core';
// Shadows db-core's connectDB (explicit exports beat star re-exports): every
// app-layer connect also bootstraps the model price catalog exactly once.
export { connectDB, seedModelCatalogs, whenCatalogSeeded } from './priceCatalogBootstrap';
export { ensureKeyringLoaded, loadKeyringInBackground } from './security/loadKeyringFromResource';
export * from './modelStorageSync';
export * from './utils/uniqueIndexes';
export * from './modelListRevision';
export * from './utils/ability';
export { migrateLowercaseFields } from './utils/lowercaseField';
export * from './utils/organizationSharingPolicy';
// Propagate db-core's default export (BaseRepository constructor) through the root barrel.
// export * does not re-export defaults; this explicit line is required.
export { default } from '@bike4mind/db-core';

export { mongoose };

export * from './utils/feedbackNotes';

export * from './utils/feedbackAi';

export * from './utils/orgAlertUsers';
export * from './utils/orgAlertErasure';
export * from './utils/organizationRetention';
