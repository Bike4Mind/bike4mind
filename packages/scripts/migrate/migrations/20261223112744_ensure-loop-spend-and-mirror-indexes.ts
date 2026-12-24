import { AgentExecutionModel, LoopMirror } from '@bike4mind/database';
import { ensureIndexes } from './20261209130410_ensure-loop-indexes';
import { type MigrationFile } from './index';

/** The index the budget sums find a loop run's background subagents by, and the unique one behind desktop loop mirrors. */
const migration: MigrationFile = {
  id: 20261223112744,
  name: 'ensure loop spend and mirror indexes',
  rerunSafe: 'createIndex is a no-op for an index that already exists, so a rerun only builds what is missing.',

  up: async () => {
    await ensureIndexes(AgentExecutionModel, [{ loopSpendId: 1, createdAt: 1 }]);
    await ensureIndexes(LoopMirror, [{ userId: 1, localLoopId: 1 }]);
  },

  down: async () => {
    // Indexes are additive; removal, if ever wanted, is a deliberate forward migration.
  },
};

export default migration;
