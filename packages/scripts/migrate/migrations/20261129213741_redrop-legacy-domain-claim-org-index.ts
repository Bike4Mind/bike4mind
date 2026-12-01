import dropLegacyIndex from './20261117212931_drop-legacy-domain-claim-org-index';
import type { MigrationFile } from './index';

// The legacy index came back after the first drop ran, most likely rebuilt by autoIndex in code
// that still declared it. No current schema declares it.
const migration: MigrationFile = {
  id: 20261129213741,
  name: 'redrop legacy domain claim org index',
  rerunSafe: 'It reruns an up() that ensures the replacement indexes and returns early once the legacy index is gone.',
  up: () => dropLegacyIndex.up(),
  // Do not recreate the legacy index: it cannot tell Space claims apart.
  down: async () => {},
};
export default migration;
