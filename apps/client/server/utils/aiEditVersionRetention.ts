import {
  isModerationEvidenceHold,
  resolveAiEditVersionRetention,
  type IFabFile,
  type IFabFileVersion,
} from '@bike4mind/common';
import { adminSettingsRepository } from '@bike4mind/database';
import { getSettingsByNames } from '@bike4mind/utils';
import { Logger } from '@bike4mind/observability';
import { getFilesStorage } from '@bike4mind/server-utils/utils/storage/index';

/** The admin-configured AI-edit version cap. Never throws: a settings outage must not fail an edit. */
export async function getAiEditVersionRetention(): Promise<number> {
  try {
    const values = await getSettingsByNames(['AiEditVersionRetention'], { adminSettings: adminSettingsRepository });
    return resolveAiEditVersionRetention(values.AiEditVersionRetention);
  } catch (err) {
    Logger.globalInstance.warn('[aiEditVersionRetention] could not read setting; using default', err);
    return resolveAiEditVersionRetention(undefined);
  }
}

/**
 * Best-effort delete of the objects behind versions trimmed by `appendEditedVersion`. Call only
 * after the DB write that drops them from `versions[]` has succeeded; a failed delete just
 * orphans the object, it never fails the edit. `async` in the map turns a synchronous throw from
 * `getFilesStorage()` into a rejection that `allSettled` absorbs.
 */
export async function deleteDroppedVersions(dropped: Pick<IFabFileVersion, 'filePath'>[]): Promise<void> {
  const results = await Promise.allSettled(dropped.map(async v => getFilesStorage().delete(v.filePath)));
  results.forEach((result, i) => {
    if (result.status === 'rejected') {
      Logger.globalInstance.warn(
        `[aiEditVersionRetention] failed to delete superseded object ${dropped[i].filePath}`,
        result.reason
      );
    }
  });
}

/**
 * Best-effort delete of the object a text edit moved `filePath` off, which nothing would remove later.
 * `file` is the row as read BEFORE the edit. Call only after the repoint has committed. A key that
 * `versions[]` still lists is kept. The manual save does the same in fabFileService/update.ts.
 */
export async function deleteReplacedObject(
  file: Pick<IFabFile, 'filePath' | 'versions' | 'moderationStatus' | 'blockReason'>
): Promise<void> {
  const { filePath, versions } = file;
  if (!filePath || isModerationEvidenceHold(file) || versions?.some(v => v.filePath === filePath)) return;
  await deleteDroppedVersions([{ filePath }]);
}
