import { AdminSettings } from '@bike4mind/database';
import { z } from 'zod';
import { type MigrationFile } from './index';

const RULES = 'freeTierFeatureAccess';
const MINUTES = 'freeTierDailyVoiceMinutes';
const RESERVED = 'voicePaidReservedCalls';
const PLATFORM = 'voicePlatformMaxConcurrentCalls';
const DEFAULT_PLATFORM_CALLS = 10;
const MAX_ATTEMPTS = 5;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Reads a stored number as the settings registry does; undefined where it would use the default. */
function storedInt(value: unknown, max: number): number | undefined {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) return undefined;
  return z.coerce.number().int().min(0).max(max).safeParse(value).data;
}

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

async function voiceLimitsFromOldSettings(): Promise<Record<string, number>> {
  const rows = await AdminSettings.collection.find({ settingName: { $in: [MINUTES, RESERVED, PLATFORM] } }).toArray();
  const stored = new Map<string, unknown>(rows.map(row => [row.settingName, row.settingValue]));

  const limits: Record<string, number> = {};
  const minutes = storedInt(stored.get(MINUTES), 1440);
  if (minutes !== undefined) limits.dailyLimit = minutes;
  const reserved = storedInt(stored.get(RESERVED), 1000);
  const platform = storedInt(stored.get(PLATFORM), 1000) ?? DEFAULT_PLATFORM_CALLS;
  // With no platform cap the reserve is ignored, so there is no free share to carry over.
  if (reserved !== undefined && platform > 0) limits.maxConcurrent = Math.max(0, platform - reserved);
  return limits;
}

/**
 * Copies stored free voice limits into the voiceConversation rule of freeTierFeatureAccess. The old rows stay:
 * releases still running read them, and they remain the fallback for a field the rule does not set.
 */
const migration: MigrationFile = {
  id: 20261223124325,
  name: 'move free voice limits into feature rule',
  rerunSafe:
    'Only fields missing from the voice rule are filled, in one conditional write, so a rerun changes nothing.',

  up: async () => {
    const limits = await voiceLimitsFromOldSettings();
    if (Object.keys(limits).length === 0) return;

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const row = await AdminSettings.collection.findOne({ settingName: RULES });
      const rules = parseRules(row?.settingValue);
      const voice = rules?.voiceConversation ?? {};
      if (!rules || !isPlainObject(voice)) {
        console.warn(`[move-free-voice-limits] ${RULES} is unreadable; left as it is`);
        return;
      }
      const missing = Object.fromEntries(Object.entries(limits).filter(([field]) => voice[field] === undefined));
      if (Object.keys(missing).length === 0) return;

      const settingValue = { ...rules, voiceConversation: { ...voice, ...missing } };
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
      console.log(`[move-free-voice-limits] set ${Object.keys(missing).join(', ')} on the voice rule`);
      return;
    }
    throw new Error(`[move-free-voice-limits] ${RULES} kept changing; run the migration again`);
  },

  // The old rows were never changed, so there is nothing to restore.
  down: async () => {},
};

export default migration;
