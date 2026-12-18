import { SkillListing } from '@bike4mind/database';
import { type MigrationFile } from './index';

// Before maintainers could submit versions, every live version was the author's own, so the live
// version is exactly the author's base.
const migration: MigrationFile = {
  id: 20261130054704,
  name: 'backfill skill listing author base',
  rerunSafe: 'It only sets authorBaseVersionId where it is missing or null, so a rerun finds nothing left to change.',

  up: async () => {
    // update-validators-off: a pipeline update copying one stored field to another needs no validation
    await SkillListing.collection.updateMany({ currentApprovedVersionId: { $ne: null }, authorBaseVersionId: null }, [
      { $set: { authorBaseVersionId: '$currentApprovedVersionId' } },
    ]);
  },

  // Harmless to leave in place: the field is only read as the author's base.
  down: async () => {},
};

export default migration;
