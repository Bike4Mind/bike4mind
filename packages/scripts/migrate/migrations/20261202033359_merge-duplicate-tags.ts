import mongoose from 'mongoose';
import { type MigrationFile } from './index';

type Candidate = { _id: mongoose.Types.ObjectId; createdAt?: Date | null };

const byOldest = (a: Candidate, b: Candidate) => {
  const at = a.createdAt ? new Date(a.createdAt).getTime() : Number.POSITIVE_INFINITY;
  const bt = b.createdAt ? new Date(b.createdAt).getTime() : Number.POSITIVE_INFINITY;
  return at - bt || String(a._id).localeCompare(String(b._id));
};

// The only stored tag id is ResearchTask.fileTagId; file and session tags are held by name.
const migration: MigrationFile = {
  id: 20261202033359,
  name: 'merge-duplicate-tags',
  rerunSafe:
    'Groups are recomputed from the tags still present, references are re-pointed before the extras are deleted, and a finished run leaves no group to merge.',

  up: async () => {
    const tags = mongoose.connection.collection('tags');
    const researchTasks = mongoose.connection.collection('researchtasks');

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
