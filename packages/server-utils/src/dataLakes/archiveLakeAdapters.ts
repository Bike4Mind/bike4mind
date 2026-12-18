import {
  dataLakeRepository,
  dataLakeBatchRepository,
  dataLakeAccessGrantRepository,
  fabFileRepository,
  fabFileChunkRepository,
} from '@bike4mind/database';
import { FabFileChunkSearchIndex } from '@bike4mind/fab-pipeline';
import { selfHostOpenSearchEnabled } from '@bike4mind/db-core';
import { dataLakeService } from '@bike4mind/services';
import { lakeConfigAuditDb } from './lakeConfigAuditDb';
import { disableDriveConnectionForLake } from '../integrations/google/drive/common';
import { disableGitHubConnectionForLake } from '../integrations/github/dataLake/githubLakeConnection';

export type ArchiveLakeAdapters = Parameters<typeof dataLakeService.archiveDataLake>[2];

/**
 * Undefined everywhere except self-host OpenSearch (see ports.ts) - Atlas's vector index lives
 * on the FabFileChunk collection itself, so removing chunks there already removes it; only a
 * genuinely separate store needs this port wired.
 */
export const lakeRetrievalIndex = () =>
  selfHostOpenSearchEnabled()
    ? dataLakeService.openSearchRetrievalIndex({
        db: { fabFileChunks: fabFileChunkRepository },
        searchIndex: FabFileChunkSearchIndex,
      })
    : undefined;

/** The full adapter set archiveDataLake needs, shared by the lifecycle route and the placeholder sweep. */
export const buildArchiveLakeAdapters = (logger: ArchiveLakeAdapters['logger']): ArchiveLakeAdapters => ({
  db: {
    dataLakes: dataLakeRepository,
    dataLakeAccessGrants: dataLakeAccessGrantRepository,
    batches: dataLakeBatchRepository,
    fabFiles: fabFileRepository,
    fabFileChunks: fabFileChunkRepository,
    ...lakeConfigAuditDb,
  },
  retrievalIndex: lakeRetrievalIndex(),
  disableDriveConnection: async ({ dataLakeId }) => {
    await disableDriveConnectionForLake(dataLakeId);
  },
  disableGitHubConnection: async ({ dataLakeId }) => {
    await disableGitHubConnectionForLake(dataLakeId);
  },
  logger,
});
