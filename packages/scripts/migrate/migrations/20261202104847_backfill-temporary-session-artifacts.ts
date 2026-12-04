import { Artifact, Session } from '@bike4mind/database';
import { type MigrationFile } from './index';

const BATCH_SIZE = 1000;

/**
 * Marks artifacts made in a temporary session before artifacts carried the marker (including the
 * admin assistant sessions 20261201124904 turned temporary), so they leave the owner's artifact
 * lists and search like their session did.
 *
 * Raw driver on both sides: Session reads skip temporary rows through the model, and
 * `retentionMode` is immutable on Artifact, so a Mongoose update would drop the $set. Soft-deleted
 * sessions are included. Artifact `sessionId` is a string, Session `_id` an ObjectId.
 */
const migration: MigrationFile = {
  id: 20261202104847,
  name: 'backfill temporary session artifacts',
  rerunSafe: 'It only sets retentionMode where it is not already temporary, so a rerun finds nothing left to change.',

  up: async () => {
    const sessions = await Session.collection
      .find({ retentionMode: 'temporary' }, { projection: { _id: 1 } })
      .toArray();
    const sessionIds = sessions.map(s => String(s._id));
    for (let i = 0; i < sessionIds.length; i += BATCH_SIZE) {
      // update-validators-off: sets one enum value the schema declares
      await Artifact.collection.updateMany(
        { sessionId: { $in: sessionIds.slice(i, i + BATCH_SIZE) }, retentionMode: { $ne: 'temporary' } },
        { $set: { retentionMode: 'temporary' } }
      );
    }
  },

  // Not reversed: a temporary session's artifact must never reappear in the owner's artifact list.
  down: async () => {},
};

export default migration;
