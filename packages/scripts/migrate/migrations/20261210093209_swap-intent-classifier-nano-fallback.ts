import { AdminSettings } from '@bike4mind/database';
import { type MigrationFile } from './index';

const SETTING_NAME = 'orchestrationDefaults';
const FIELD = 'settingValue.intentClassifier.fallbackModels';
const OLD = 'gpt-5.4-nano';
const NEW = 'gpt-6-luna';

/**
 * Swaps the deprecated gpt-5.4-nano for gpt-6-luna (cheaper: $0.10/$0.50 against $0.20/$1.25 per 1M)
 * in the stored intent-classifier fallback list, matching the IntentClassifierConfigSchema default.
 * Touches only that array; a list that already names Luna just drops nano.
 */
const migration: MigrationFile = {
  id: 20261210093209,
  name: 'swap-intent-classifier-nano-fallback',
  rerunSafe: 'Both updates match only a list that still names gpt-5.4-nano, so a rerun changes nothing.',

  up: async () => {
    // update-validators-off: native update of one string inside a Mixed settingValue; no schema validators apply.
    const pulled = await AdminSettings.collection.updateOne(
      { settingName: SETTING_NAME, [FIELD]: { $all: [OLD, NEW] } },
      { $pull: { [FIELD]: OLD } }
    );
    // update-validators-off: same native string swap inside the Mixed settingValue.
    const swapped = await AdminSettings.collection.updateOne(
      { settingName: SETTING_NAME, [FIELD]: OLD },
      { $set: { [`${FIELD}.$`]: NEW } }
    );
    console.log(
      `[swap-intent-classifier-nano-fallback] dropped nano from ${pulled.modifiedCount}, swapped it in ${swapped.modifiedCount} row(s)`
    );
  },

  // Not restored: gpt-5.4-nano is deprecated, and an admin may have picked Luna since.
  down: async () => {},
};

export default migration;
