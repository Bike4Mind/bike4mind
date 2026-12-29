import {
  activeTemporaryChange,
  canSetTemporarily,
  isTemporaryEndInRange,
  publicSafeSettingKeys,
  resolveSettingDefinition,
  TEMPORARY_SETTING_FIELD,
  TEMPORARY_SETTING_RANGE_MESSAGE,
  TEMPORARY_SETTING_SAME_VALUE_MESSAGE,
  valueAfterTemporaryChange,
  type TemporarySettingChange,
} from '@bike4mind/common';
import { withTransaction } from '@bike4mind/database';
import { AdminAuditLogModel } from '@bike4mind/database/models/infra/admin/AdminAuditLogModel';
import { AdminSettings } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { invalidateSettingsCache } from '@bike4mind/utils';
import type { AdminAuditWriter } from './adminAudit';
import { recordAdminSettingChangeWith } from './adminSettingsAudit';
import { BadRequestError } from './errors';
import { materializePublicSettingsArtifact } from './publicSettingsArtifact';

type StoredRow = { settingValue?: unknown; temporaryChange?: TemporarySettingChange | null } | null | undefined;

/** Refuses a temporary save the setting or the end time does not allow, against the server's clock. */
export function assertTemporaryChangeAllowed(settingName: string, endsAt: Date, now: Date): void {
  if (!canSetTemporarily(settingName)) {
    throw new BadRequestError(`${settingName} can't be changed temporarily.`);
  }
  if (!isTemporaryEndInRange(endsAt, now)) throw new BadRequestError(TEMPORARY_SETTING_RANGE_MESSAGE);
}

/**
 * The marker to store with a temporary `value`, given the row it replaces. Changing a value that is already
 * temporary keeps the original one to go back to.
 */
export function buildTemporaryChange(
  settingName: string,
  {
    existing,
    value,
    endsAt,
    setBy,
  }: { existing: StoredRow; value: unknown; endsAt: Date; setBy: TemporarySettingChange['setBy'] }
): TemporarySettingChange {
  if (typeof value !== 'number' && typeof value !== 'boolean') {
    throw new BadRequestError(`${settingName} can't be changed temporarily.`);
  }
  const active = activeTemporaryChange(existing);
  const previous = active
    ? { hadRow: active.hadRow, previousValue: active.previousValue }
    : { hadRow: !!existing, previousValue: existing?.settingValue ?? null };
  if (valueAfterTemporaryChange(settingName, previous) === value) {
    throw new BadRequestError(TEMPORARY_SETTING_SAME_VALUE_MESSAGE);
  }
  return { value, ...previous, endsAt, setBy };
}

export type EndTemporaryChangeResult =
  /** The value went back. */
  | 'reverted'
  /** A later write had already replaced the temporary value, so only the marker was dropped. */
  | 'superseded'
  /** No marker, or it is not due yet: another run or an admin got here first. */
  | 'none';

/**
 * Puts a temporary value back and records it, in one transaction. Both writes match the exact marker and
 * value they read, so of two concurrent callers only one changes the row and writes the audit entry, and a
 * value saved in between is never overwritten. Does not refresh the public artifact.
 */
export async function endTemporaryChange(
  settingName: string,
  {
    write,
    dueBy,
    describe,
  }: {
    write: AdminAuditWriter;
    /** Only end a change whose time is up by now; omit to end it early. */
    dueBy?: Date;
    describe: (change: TemporarySettingChange) => { summary: string; reason?: string };
  }
): Promise<EndTemporaryChangeResult> {
  // A contributed key lies outside the SettingKey registry, so IAdminSettings cannot type these filters.
  const keyFilter: Record<string, unknown> = { settingName };
  const result = await withTransaction(async (): Promise<EndTemporaryChangeResult> => {
    const row = await AdminSettings.findOne(keyFilter).lean();
    const marker = row?.temporaryChange;
    if (!row || !marker) return 'none';
    if (dueBy && new Date(marker.endsAt) > dueBy) return 'none';

    const markerFilter: Record<string, unknown> = {
      ...keyFilter,
      [`${TEMPORARY_SETTING_FIELD}.endsAt`]: marker.endsAt,
    };
    if (!activeTemporaryChange(row)) {
      await AdminSettings.updateOne(
        markerFilter,
        { $unset: { [TEMPORARY_SETTING_FIELD]: 1 } },
        { runValidators: true }
      );
      return 'superseded';
    }

    const activeFilter: Record<string, unknown> = { ...markerFilter, settingValue: marker.value };
    const changed = marker.hadRow
      ? (
          await AdminSettings.updateOne(
            activeFilter,
            {
              $set: { settingValue: marker.previousValue },
              $unset: { [TEMPORARY_SETTING_FIELD]: 1 },
            },
            { runValidators: true }
          )
        ).modifiedCount
      : (await AdminSettings.deleteOne(activeFilter, { hardDelete: true })).deletedCount;
    if (!changed) return 'none';

    await recordAdminSettingChangeWith(write, {
      settingName,
      before: marker.value,
      after: marker.hadRow ? marker.previousValue : null,
      details: { temporaryChange: { setBy: marker.setBy, endsAt: new Date(marker.endsAt).toISOString() } },
      ...describe(marker),
    });
    return 'reverted';
  });
  if (result === 'reverted') invalidateSettingsCache(settingName);
  return result;
}

/** How long after a public setting changed each run still refreshes the public artifact. */
const PUBLIC_REFRESH_WINDOW_MS = 30 * 60 * 1000;

/**
 * The audit entry commits with the value, so it outlives a run that stopped before its artifact upload: the
 * next runs see it and refresh again. Served by the target.kind / target.id / occurredAt index.
 */
const publicSettingChangedSince = async (since: Date): Promise<boolean> =>
  (await AdminAuditLogModel.exists({
    'target.kind': 'settings',
    'target.id': { $in: publicSafeSettingKeys() },
    occurredAt: { $gte: since },
  })) !== null;

export type DueTemporarySettingsSummary = { reverted: string[]; superseded: string[]; failed: string[] };

type SweepLogger = {
  info: (message: string, meta?: Record<string, unknown>) => void;
  error: (message: string, meta?: Record<string, unknown>) => void;
};

/**
 * Puts back every temporary value whose time is up. One failure never stops the others: it is logged, listed
 * in `failed`, and retried by the next run because its marker is still there.
 */
export async function endDueTemporarySettings({
  write,
  logger,
  now = new Date(),
}: {
  write: AdminAuditWriter;
  logger: SweepLogger;
  now?: Date;
}): Promise<DueTemporarySettingsSummary> {
  const due = await AdminSettings.find(
    { [`${TEMPORARY_SETTING_FIELD}.endsAt`]: { $lte: now } } as Record<string, unknown>,
    { settingName: 1 }
  ).lean();
  const summary: DueTemporarySettingsSummary = { reverted: [], superseded: [], failed: [] };

  for (const { settingName } of due) {
    try {
      const result = await endTemporaryChange(settingName, {
        write,
        dueBy: now,
        describe: change => ({
          summary: `${settingName} went back after a temporary change set by ${change.setBy.name}`,
          reason: 'The temporary value reached its end time.',
        }),
      });
      if (result === 'reverted') summary.reverted.push(settingName);
      if (result === 'superseded') summary.superseded.push(settingName);
    } catch (error) {
      logger.error('[TEMPORARY_SETTING_GO_BACK_FAILED]', { settingName, error });
      summary.failed.push(settingName);
    }
  }

  const publicSettingWentBack = summary.reverted.some(name => resolveSettingDefinition(name)?.publicSafe);
  if (publicSettingWentBack || (await publicSettingChangedSince(new Date(now.getTime() - PUBLIC_REFRESH_WINDOW_MS)))) {
    await materializePublicSettingsArtifact({ info: message => logger.info(message) });
  }
  return summary;
}
