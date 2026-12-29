import { isFullAdminOnlySetting, isRegisteredSettingKey, resolveSettingDefinition } from './schemas/settings';
import { isSignupGrantGuardedSaveKey } from './signupGrantGuard';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

export const TEMPORARY_SETTING_MIN_MS = 15 * MINUTE_MS;
export const TEMPORARY_SETTING_MAX_MS = 90 * DAY_MS;
/** Past this long after its end time, a value that is still in place is reported as failed. */
export const TEMPORARY_SETTING_OVERDUE_MS = 15 * MINUTE_MS;

export const TEMPORARY_SETTING_RANGE_MESSAGE = 'Pick a time between 15 minutes and 90 days from now.';
export const TEMPORARY_SETTING_SAME_VALUE_MESSAGE = 'Pick a value that is different from the one it goes back to.';

/**
 * Stored on the setting's own row while its value is temporary. Admin-only: every path that hands a raw row
 * to someone who cannot manage settings must drop it (see TEMPORARY_SETTING_FIELD).
 */
export interface TemporarySettingChange {
  /** The temporary value as stored. The marker counts only while the row still holds this value. */
  value: number | boolean;
  /** The stored value to go back to; null when `hadRow` is false. */
  previousValue: unknown;
  /** False when nothing was saved before, so going back deletes the row and the default applies again. */
  hadRow: boolean;
  /** A Date in the database, an ISO string over the wire. */
  endsAt: Date | string;
  setBy: { userId: string; name: string };
}

/** The row field holding the marker, for projections and strips. */
export const TEMPORARY_SETTING_FIELD = 'temporaryChange';

/** Settings whose save has its own guard, which a scheduled change back would skip. */
const SELF_GUARDED_KEYS: ReadonlySet<string> = new Set([
  'enforceCredits',
  'pricePerCredit',
  'forcedRetrievalMinSimilarityPct',
]);

/** Whether `key` may hold a temporary value: a plain number or on/off setting that anyone managing settings can save. */
export function canSetTemporarily(key: string): boolean {
  if (!isRegisteredSettingKey(key)) return false;
  const definition = resolveSettingDefinition(key);
  if (!definition || (definition.type !== 'number' && definition.type !== 'boolean')) return false;
  return !(
    definition.isSensitive ||
    definition.changesCustomerPrice ||
    definition.clearDeletesRow ||
    isFullAdminOnlySetting(key) ||
    isSignupGrantGuardedSaveKey(key) ||
    SELF_GUARDED_KEYS.has(key)
  );
}

export function isTemporaryEndInRange(endsAt: Date, now: Date): boolean {
  const remaining = endsAt.getTime() - now.getTime();
  return remaining >= TEMPORARY_SETTING_MIN_MS && remaining <= TEMPORARY_SETTING_MAX_MS;
}

/** The row's marker, or null when there is none or a later write already replaced the temporary value. */
export function activeTemporaryChange(
  row: { settingValue?: unknown; temporaryChange?: TemporarySettingChange | null } | null | undefined
): TemporarySettingChange | null {
  const marker = row?.temporaryChange;
  return marker && row.settingValue === marker.value ? marker : null;
}

/** The value in effect once the temporary one ends: the stored value as the setting reads it, else the default. */
export function valueAfterTemporaryChange(
  key: string,
  { hadRow, previousValue }: Pick<TemporarySettingChange, 'hadRow' | 'previousValue'>
): unknown {
  const definition = resolveSettingDefinition(key);
  const parsed = hadRow ? definition?.schema.safeParse(previousValue) : undefined;
  return parsed?.success ? parsed.data : definition?.defaultValue;
}
