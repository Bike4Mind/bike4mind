import type { IFabFileDocument, LakeMembershipChangeOrigin } from '@bike4mind/common';
import { satisfiesMembershipScope, type MembershipActor, type MembershipLake } from './lakeMembership';
import { resolveLakeMembershipScope } from './lakeMembershipScope';
import { recordLakeMembershipChange, type LakeMembershipAuditAdapters } from './recordLakeMembershipChange';

/**
 * Record an 'added' membership event for each lake a NEWLY CREATED file is a member of. A create
 * door stamps the lake tag on the row itself rather than going through `addFileToLake`, so without
 * this the join leaves no trace in History or the lake feed.
 *
 * `lakes` are the lakes the door's tag gate resolved (`assertCanWriteDataLakeTags`); membership is
 * re-checked against the file's FINAL tags with the read path's own predicate. Best-effort, like
 * every membership audit: the file already exists, so a failed event write never fails the create.
 *
 * The connector door (`ingestLakeFile`) records its own 'added' row and must not call this too.
 */
export const recordCreatedFileJoins = async (
  actor: MembershipActor,
  lakes: readonly MembershipLake[],
  file: Pick<IFabFileDocument, 'id' | 'userId' | 'tags'>,
  { db, logger }: LakeMembershipAuditAdapters,
  { origin = 'person' }: { origin?: LakeMembershipChangeOrigin } = {}
): Promise<void> => {
  if (!db.lakeMembershipChangeEvents || lakes.length === 0) return;
  const seen = new Set<string>();
  for (const lake of lakes) {
    if (seen.has(lake.id)) continue;
    seen.add(lake.id);
    try {
      if (!satisfiesMembershipScope(resolveLakeMembershipScope(lake), file)) continue;
      await recordLakeMembershipChange({ actor, lake, fabFileId: file.id, action: 'added', origin }, { db, logger });
    } catch (err) {
      logger?.warn?.('[dataLakes] file created in a lake but its join event did not persist', {
        dataLakeId: lake.id,
        fabFileId: file.id,
        err,
      });
    }
  }
};
