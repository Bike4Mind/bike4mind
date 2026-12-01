import mongoose from 'mongoose';

/**
 * Keeps a `<field>Lower` copy of each listed field, with an index on it, populated on save and on
 * updates. FabFile's `fileNameLower` still relies on it; dropping the field needs a migration.
 */
export function addLowercaseField(schema: mongoose.Schema, options: { fields: string[] }): void {
  options.fields.forEach(field => {
    const lowerField = `${field}Lower`;
    schema.add({ [lowerField]: { type: String } });
    schema.index({ [lowerField]: 1 });
  });

  schema.pre(['save', 'findOneAndUpdate', 'updateOne', 'updateMany'], function () {
    // `this` is either the document (save) or the query (update); both expose the
    // fields we touch via a string-keyed view.
    const doc = this as unknown as Record<string, unknown> & {
      _update?: { $set?: Record<string, unknown> } & Record<string, unknown>;
    };

    const data: Record<string, unknown> = doc._update?.$set || doc._update || doc;

    options.fields.forEach(field => {
      const value = data[field];
      // Truthy check, then .toLowerCase() via cast: a non-string value throws, as it always has.
      if (value) {
        data[`${field}Lower`] = (value as string).toLowerCase();
      }
    });
  });
}

/** Backfills `<field>Lower` on documents that predate addLowercaseField. Used by a migration. */
export async function migrateLowercaseFields<T>(
  model: mongoose.Model<T>,
  fields: string[],
  batchSize = 100
): Promise<number> {
  let processed = 0;

  for (;;) {
    const docs = await model
      .find({
        $or: fields.map(field => ({
          [field]: { $exists: true },
          [`${field}Lower`]: { $exists: false },
        })),
      } as mongoose.FilterQuery<T>)
      .limit(batchSize);

    if (docs.length === 0) break;

    const bulkOps = docs.map(doc => {
      const update: Record<string, string> = {};
      const docRecord = doc as unknown as Record<string, unknown>;
      fields.forEach(field => {
        const value = docRecord[field];
        if (value) {
          update[`${field}Lower`] = (value as string).toLowerCase();
        }
      });

      return {
        updateOne: {
          filter: { _id: doc._id },
          update: { $set: update },
        },
      };
    });

    // mongoose 8.24 types bulkWrite's ops against T, and the dynamically-keyed `${field}Lower`
    // $set entries aren't statically known on T. The op shape is correct at runtime.
    await model.bulkWrite(bulkOps as Parameters<typeof model.bulkWrite>[0]);
    processed += bulkOps.length;
  }

  return processed;
}
