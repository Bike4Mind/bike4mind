import { DataLakeModel, LakeAccessEventModel, LakeFollow } from '@bike4mind/database';
import mongoose from 'mongoose';
import { type MigrationFile } from './index';

// Seeds follows from read history so turning on EnableLakeFollow does not silently drop a public
// lake someone already uses. Browse rows are catalog views, not use.
const migration: MigrationFile = {
  id: 20261201002559,
  name: 'follow-existing-public-lake-readers',
  rerunSafe:
    'Each follow is an upsert on (userId, dataLakeId) that only sets source on insert, so a rerun inserts nothing new.',

  up: async () => {
    const lakes = await DataLakeModel.find({ isPublic: true, status: 'active' }, { createdByUserId: 1 }).lean();
    let lakesScanned = 0;
    let readers = 0;
    let inserted = 0;
    for (const lake of lakes) {
      lakesScanned++;
      const lakeId = String(lake._id);
      const principalIds: string[] = await LakeAccessEventModel.distinct('principalId', {
        principalKind: 'user',
        resolvedLakeIds: lakeId,
        // The model writes servedNothing only when true, so `false` would match nothing.
        servedNothing: { $ne: true },
        surface: { $ne: 'data-lake-public-browse' },
      });
      const followers = principalIds.filter(id => id !== String(lake.createdByUserId));
      readers += followers.length;
      if (followers.length === 0) continue;
      const ops = followers.map(userId => ({
        updateOne: {
          filter: { userId, dataLakeId: lakeId },
          update: { $setOnInsert: { source: 'migration' as const } },
          upsert: true,
        },
      }));
      try {
        inserted += (await LakeFollow.bulkWrite(ops, { ordered: false })).upsertedCount;
      } catch (err) {
        // A concurrent follow can win the unique index between filter and upsert; ordered:false finishes the rest.
        if (!(err instanceof mongoose.mongo.MongoBulkWriteError)) throw err;
        const writeErrors = [err.writeErrors].flat();
        if (writeErrors.some(e => e.code !== 11000)) throw err;
        inserted += err.result.upsertedCount;
      }
    }
    console.log(`follow-existing-public-lake-readers: lakes=${lakesScanned} readers=${readers} inserted=${inserted}`);
  },

  // Seeded follows are indistinguishable from later ones once edited, so leave them in place.
  down: async () => {},
};

export default migration;
