import {
  activeTemporaryChange,
  isTemporaryEndInRange,
  TEMPORARY_SETTING_OVERDUE_MS,
  TEMPORARY_SETTING_RANGE_MESSAGE,
  TEMPORARY_SETTING_SAME_VALUE_MESSAGE,
  valueAfterTemporaryChange,
  type IAdminSettings,
  type SettingKey,
  type TemporarySettingChange,
} from '@bike4mind/common';
import dayjs from 'dayjs';

const HOUR_MS = 60 * 60 * 1000;
const PRESET_MS = { '24h': 24 * HOUR_MS, '7d': 7 * 24 * HOUR_MS } as const;

/**
 * How long a staged value should last. null is "not chosen", which saves like `keep`; `keep` is an explicit
 * choice, so it can make an active temporary value permanent without editing it. `custom.at` is the raw
 * datetime-local text, in the viewer's time zone.
 */
export type Hold =
  { kind: 'keep' } | { kind: keyof typeof PRESET_MS } | { kind: 'custom'; at: string } | { kind: 'goBack' } | null;

/** A staged value and how long it lasts; `hold` stays null for a setting that cannot be temporary. */
export type FieldDraft<T> = { value: T; hold: Hold };

/** Editing the value cancels a staged "go back"; a chosen duration stays, even while typing passes the saved value. */
export const withValue = <T>({ hold }: FieldDraft<T>, value: T): FieldDraft<T> => ({
  value,
  hold: hold?.kind === 'goBack' ? null : hold,
});

/** Choosing a duration after "go back" applies to the saved value, not the one that was going back. */
export const withHold = <T>(draft: FieldDraft<T>, hold: Hold, saved: T): FieldDraft<T> => ({
  value: draft.hold?.kind === 'goBack' ? saved : draft.value,
  hold,
});

/** Whether the hold is a change by itself, with the value unedited: only while a temporary value is active. */
export const isHoldStaged = (hold: Hold, state: TemporaryState | null): boolean =>
  hold !== null && Boolean(state?.active);

/** The value a setting returns to; `isDefault` when nothing was saved before. */
export type GoesBackTo = { value: number | boolean; isDefault: boolean };

export type TemporaryState = { active: TemporarySettingChange | null; goesBackTo: GoesBackTo };

export function readTemporaryState(key: SettingKey, row: IAdminSettings | undefined): TemporaryState {
  const active = activeTemporaryChange(row);
  const previous = active ?? { hadRow: row !== undefined, previousValue: row?.settingValue };
  return {
    active,
    goesBackTo: {
      // Only number and on/off settings reach here (canSetTemporarily).
      value: valueAfterTemporaryChange(key, previous) as number | boolean,
      isDefault: !previous.hadRow,
    },
  };
}

export const isOverdue = (active: TemporarySettingChange, now: Date): boolean =>
  now.getTime() - new Date(active.endsAt).getTime() > TEMPORARY_SETTING_OVERDUE_MS;

export const isTemporaryHold = (hold: Hold): hold is Exclude<Hold, null | { kind: 'keep' } | { kind: 'goBack' }> =>
  hold !== null && hold.kind !== 'keep' && hold.kind !== 'goBack';

export const toLocalInputValue = (at: Date | string): string => dayjs(at).format('YYYY-MM-DDTHH:mm');

/** When a hold ends, or null when it does not (or the custom time is not filled in). */
export function holdEndsAt(hold: Hold, now: Date): Date | null {
  if (!isTemporaryHold(hold)) return null;
  if (hold.kind !== 'custom') return new Date(now.getTime() + PRESET_MS[hold.kind]);
  const parsed = dayjs(hold.at);
  return hold.at && parsed.isValid() ? parsed.toDate() : null;
}

/** Why the staged change cannot be saved, in the words shown under the field and in the SaveBar. */
export function holdError(
  key: SettingKey,
  { value, hold, goesBackTo }: { value: unknown; hold: Hold; goesBackTo: GoesBackTo },
  now: Date
): string | undefined {
  if (!isTemporaryHold(hold)) return undefined;
  const endsAt = holdEndsAt(hold, now);
  if (!endsAt || !isTemporaryEndInRange(endsAt, now)) return TEMPORARY_SETTING_RANGE_MESSAGE;
  // Read the way the server will: a cleared number saves as its default.
  const saved = valueAfterTemporaryChange(key, { hadRow: true, previousValue: value });
  return saved === goesBackTo.value ? TEMPORARY_SETTING_SAME_VALUE_MESSAGE : undefined;
}

/** The extra update arguments for a hold; empty for an ordinary save. */
export function holdSaveOptions(hold: Hold, now: Date): { temporary?: { until: string }; goBack?: true } {
  if (hold?.kind === 'goBack') return { goBack: true };
  const endsAt = holdEndsAt(hold, now);
  if (!endsAt) {
    if (isTemporaryHold(hold)) throw new Error(TEMPORARY_SETTING_RANGE_MESSAGE);
    return {};
  }
  // Checked again here because a custom time can pass while the change waits to be saved.
  if (!isTemporaryEndInRange(endsAt, now)) throw new Error(TEMPORARY_SETTING_RANGE_MESSAGE);
  return { temporary: { until: endsAt.toISOString() } };
}

export function formatSettingValue(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'On' : 'Off';
  return typeof value === 'number' ? value.toLocaleString() : String(value);
}

export const formatGoesBackTo = ({ value, isDefault }: GoesBackTo): string =>
  isDefault ? `the default (${formatSettingValue(value)})` : formatSettingValue(value);

export const formatEnd = (at: Date | string): string => dayjs(at).format('ddd, D MMM YYYY, h:mm A');
export const formatEndShort = (at: Date | string): string => dayjs(at).format('D MMM, h:mm A');
