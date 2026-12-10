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
    // Swap first, then drop what is left: a list naming nano twice, or nano beside Luna, ends as one Luna.
    // update-validators-off: native update of one string inside a Mixed settingValue; no schema validators apply.
    const swapped = await AdminSettings.collection.updateOne(
      { settingName: SETTING_NAME, $and: [{ [FIELD]: OLD }, { [FIELD]: { $ne: NEW } }] },
      { $set: { [`${FIELD}.$`]: NEW } }
    );
    // `as never`: the collection is untyped (`Document`), and `$pull` does not typecheck against it.
    // update-validators-off: same native string removal inside the Mixed settingValue.
    const pulled = await AdminSettings.collection.updateOne(
      { settingName: SETTING_NAME, [FIELD]: { $all: [OLD, NEW] } },
      { $pull: { [FIELD]: OLD } } as never
    );
    console.log(
      `[swap-intent-classifier-nano-fallback] swapped nano in ${swapped.modifiedCount}, dropped it from ${pulled.modifiedCount} row(s)`
    );
    // Older rows may hold the object as a JSON string, which the dotted path cannot reach.
    if (
      await AdminSettings.collection.countDocuments({ settingName: SETTING_NAME, settingValue: { $type: 'string' } })
    ) {
      console.warn(
        `[swap-intent-classifier-nano-fallback] ${SETTING_NAME} is stored as a string; check its intent-classifier fallbacks in Admin settings`
      );
    }
  },

  // Not restored: gpt-5.4-nano is deprecated, and an admin may have picked Luna since.
  down: async () => {},
};

export default migration;
