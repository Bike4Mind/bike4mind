/**
 * Abandoned connector placeholder lake sweep.
 *
 * A connector-first GitHub connect creates a draft lake under the placeholder name before the user
 * leaves for GitHub. A connect that is never finished leaves that draft behind. This sweep archives
 * the ones that are provably unused: still a draft, still marked as awaiting the connector, still the
 * placeholder name, no files, no connector binding or in-flight claim, and untouched for a week. A
 * connect that reuses a placeholder touches `updatedAt`, so a reused one never looks idle.
 *
 * Archive, never delete: it is reversible and keeps the audit trail. Drive creates no placeholder
 * lakes, so GitHub is the only connector matched.
 *
 * Schedule: daily. Capped per run; a lake that fails is logged and skipped, never aborts the run.
 */

import { connectDB, dataLakeRepository, fabFileRepository } from '@bike4mind/database';
import { GITHUB_LAKE_PLACEHOLDER_NAME, type IDataLakeDocument } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { dataLakeService } from '@bike4mind/services';
import { buildArchiveLakeAdapters } from '@bike4mind/server-utils/dataLakes/archiveLakeAdapters';
import { assertLakeConnectorFree } from '@bike4mind/server-utils/dataLakes/assertLakeConnectorFree';
import { Config } from '@bike4mind/server-utils/utils/config';
import { Resource } from 'sst';

const logger = new Logger({ metadata: { service: 'lakePlaceholderSweep' } });

export const MAX_ARCHIVES_PER_RUN = 100;
export const IDLE_DAYS = 7;

/** No userId: canManageLake admits an admin, and the audit records an actor without one as 'system'. */
const SYSTEM_ACTOR = { userId: '', isAdmin: true, administeredOrgIds: [] as string[] };

export type LakePlaceholderSweepResult = { found: number; archived: number; skipped: number; failed: number };

export type LakePlaceholderSweepDeps = {
  now?: () => Date;
  archiveLake?: (lake: IDataLakeDocument) => Promise<unknown>;
};

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

const archiveWithService = (lake: IDataLakeDocument) =>
  dataLakeService.archiveDataLake(SYSTEM_ACTOR, lake.id, buildArchiveLakeAdapters(logger));

/** Re-reads the lake and re-applies the full candidate predicate right before archiving, since it can change after the scan. */
async function isStillAbandoned(lakeId: string, idleBefore: Date): Promise<boolean> {
  const lake = await dataLakeRepository.findById(lakeId);
  if (
    !lake ||
    lake.status !== 'draft' ||
    !lake.pendingConnector ||
    lake.name !== GITHUB_LAKE_PLACEHOLDER_NAME ||
    !lake.updatedAt ||
    lake.updatedAt >= idleBefore
  ) {
    return false;
  }
  const files = await fabFileRepository.findIdsByDataLakeTag(dataLakeService.lakeMembershipScope(lake));
  if (files.length > 0) return false;
  try {
    await assertLakeConnectorFree(lake.id, { includeClaim: true });
    return true;
  } catch {
    return false;
  }
}

export async function runLakePlaceholderSweep(
  deps: LakePlaceholderSweepDeps = {}
): Promise<LakePlaceholderSweepResult> {
  const now = deps.now ?? (() => new Date());
  const archiveLake = deps.archiveLake ?? archiveWithService;
  const idleBefore = new Date(now().getTime() - IDLE_DAYS * 24 * 60 * 60 * 1000);

  const candidates = await dataLakeRepository.findPendingPlaceholderLakes({
    connector: 'github',
    placeholder: GITHUB_LAKE_PLACEHOLDER_NAME,
    idleBefore,
    limit: MAX_ARCHIVES_PER_RUN,
  });

  const result: LakePlaceholderSweepResult = { found: candidates.length, archived: 0, skipped: 0, failed: 0 };
  for (const lake of candidates) {
    try {
      if (!(await isStillAbandoned(lake.id, idleBefore))) {
        result.skipped += 1;
        logger.info('[lakePlaceholderSweep] skipped a lake that is no longer abandoned', { dataLakeId: lake.id });
        continue;
      }
      await archiveLake(lake);
      result.archived += 1;
      logger.info('[lakePlaceholderSweep] archived an abandoned placeholder lake', { dataLakeId: lake.id });
    } catch (e) {
      result.failed += 1;
      logger.error('[lakePlaceholderSweep] failed to archive a placeholder lake', {
        dataLakeId: lake.id,
        error: errorMessage(e),
      });
    }
  }

  logger.info('[lakePlaceholderSweep] sweep complete', result);
  return result;
}

export async function handler() {
  await connectDB(Config.MONGODB_URI.replace('%STAGE%', Resource.App.stage));
  const result = await runLakePlaceholderSweep();
  return { statusCode: 200, body: JSON.stringify(result) };
}
