import mongoose from 'mongoose';
import { type MigrationFile } from './index';

type Candidate = { _id: mongoose.Types.ObjectId; createdAt?: Date | null };

const byOldest = (a: Candidate, b: Candidate) => {
  const at = a.createdAt ? new Date(a.createdAt).getTime() : Number.POSITIVE_INFINITY;
  const bt = b.createdAt ? new Date(b.createdAt).getTime() : Number.POSITIVE_INFINITY;
  return at - bt || String(a._id).localeCompare(String(b._id));
};

// Tag ids are stored in ResearchTask.fileTagId and users.preferences.favoriteTags; file and session
// tags are held by name. Tags created by a racing upsert after this runs are not merged here.
const migration: MigrationFile = {
  id: 20261202033359,
  name: 'merge-duplicate-tags',
  rerunSafe:
    'Groups are recomputed from the tags still present, references are re-pointed before the extras are deleted, and a finished run leaves no group to merge.',

  up: async () => {
    const tags = mongoose.connection.collection('tags');
    const researchTasks = mongoose.connection.collection('researchtasks');
    const users = mongoose.connection.collection('users');

    const groups = await tags
      .aggregate<{ docs: Candidate[] }>([
        {
          $group: {
            _id: { userId: '$userId', name: '$name' },
            docs: { $push: { _id: '$_id', createdAt: '$createdAt' } },
          },
        },
        { $match: { 'docs.1': { $exists: true } } },
      ])
      .toArray();

    let merged = 0;
    let repointed = 0;
    for (const { docs } of groups) {
      const [keeper, ...extras] = [...docs].sort(byOldest);
      const extraIds = extras.map(d => d._id);
      // update-validators-off: re-pointing one stored id to another needs no validation
      const res = await researchTasks.updateMany(
        { fileTagId: { $in: extraIds.map(String) } },
        { $set: { fileTagId: String(keeper._id) } }
      );
      repointed += res.modifiedCount;
      const extraStrings = extraIds.map(String);
      const favorite = { 'preferences.favoriteTags': { $in: extraStrings } };
      // Add the keeper first so a crash between the two writes never loses a favorite.
      // update-validators-off: re-pointing one stored tag id to another needs no validation
      await users.updateMany(favorite, { $addToSet: { 'preferences.favoriteTags': String(keeper._id) } });
      // update-validators-off: removing a deleted tag id needs no validation
      await users.updateMany(favorite, { $pull: { 'preferences.favoriteTags': { $in: extraStrings } } } as never);
      await tags.deleteMany({ _id: { $in: extraIds } });
      merged += extraIds.length;
    }
    console.log(
      `merge-duplicate-tags: ${groups.length} groups, ${merged} duplicate tags deleted, ${repointed} references re-pointed`
    );
  },

  // The deleted duplicates and the old reference ids are not recoverable.
  down: async () => {},
};

export default migration;
