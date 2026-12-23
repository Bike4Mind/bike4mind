import { AdminSettings } from '@bike4mind/database';
import { z } from 'zod';
import { type MigrationFile } from './index';

const RULES = 'freeTierFeatureAccess';
const MINUTES = 'freeTierDailyVoiceMinutes';
const MAX_ATTEMPTS = 5;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The stored rules as an object, or undefined when they cannot be read. */
function parseRules(stored: unknown): Record<string, unknown> | undefined {
  if (stored === undefined || stored === null) return {};
  if (typeof stored !== 'string') return isPlainObject(stored) ? stored : undefined;
  if (stored.trim() === '') return {};
  try {
    const parsed: unknown = JSON.parse(stored);
    if (parsed === null) return {};
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function storedDailyMinutes(): Promise<number | undefined> {
  const row = await AdminSettings.collection.findOne({ settingName: MINUTES });
  const value: unknown = row?.settingValue;
  // Read as the settings registry does; undefined where it would use the default.
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) return undefined;
  return z.coerce.number().int().min(0).max(1440).safeParse(value).data;
}

/**
 * Copies the stored free daily voice minutes into the voiceConversation rule of freeTierFeatureAccess. The old
 * row stays: releases still running read it, and it remains the fallback while the rule sets no minutes.
 * The free share of concurrent calls is not copied: voiceFreeLimits.ts derives it from the platform cap minus
 * the paid reserve, so it follows later changes of the cap.
 */
const migration: MigrationFile = {
  id: 20261223124325,
  name: 'move free voice limits into feature rule',
  rerunSafe:
    'The minutes are written only while the voice rule has none, in one conditional write, so a rerun changes nothing.',

  up: async () => {
    const dailyLimit = await storedDailyMinutes();
    if (dailyLimit === undefined) return;

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const row = await AdminSettings.collection.findOne({ settingName: RULES });
      const rules = parseRules(row?.settingValue);
      const voice = rules?.voiceConversation === undefined ? {} : rules.voiceConversation;
      if (!rules || !isPlainObject(voice)) {
        console.warn(`[move-free-voice-limits] ${RULES} is unreadable; left as it is`);
        return;
      }
      if (voice.dailyLimit !== undefined) return;

      const settingValue = { ...rules, voiceConversation: { ...voice, dailyLimit } };
      const now = new Date();
      if (row) {
        // Matching the value just read keeps an admin's concurrent save: the loop then re-reads it.
        // update-validators-off: native update of a Mixed settingValue; no schema validators apply.
        const { matchedCount } = await AdminSettings.collection.updateOne(
          { _id: row._id, settingValue: { $eq: row.settingValue } },
          { $set: { settingValue, updatedAt: now } }
        );
        if (matchedCount === 0) continue;
      } else {
        try {
          await AdminSettings.collection.insertOne({
            settingName: RULES,
            settingValue,
            createdAt: now,
            updatedAt: now,
          });
        } catch (error) {
          if ((error as { code?: unknown } | null)?.code !== 11000) throw error;
          continue;
        }
      }
      console.log('[move-free-voice-limits] set dailyLimit on the voice rule');
      return;
    }
    throw new Error(`[move-free-voice-limits] ${RULES} kept changing; run the migration again`);
  },

  // The old rows were never changed, so there is nothing to restore.
  down: async () => {},
};

export default migration;
