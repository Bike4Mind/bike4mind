import { SkillListingProposal } from '@bike4mind/database';
import { type MigrationFile } from './index';

// The partial unique index on open proposals is what stops two concurrent proposes leaving two open
// rows for one proposer, so build it here rather than trust autoIndex on a cold Lambda.
const migration: MigrationFile = {
  id: 20261130045644,
  name: 'ensure skill listing proposal indexes',
  rerunSafe: 'createIndexes skips indexes that already exist, so a rerun only builds what is missing.',

  up: async () => {
    await SkillListingProposal.createIndexes();
  },

  down: async () => {
    // Indexes are additive; removal, if ever wanted, is a deliberate forward migration.
  },
};

export default migration;
