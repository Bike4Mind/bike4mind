import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  selfHost: vi.fn(),
  openSearchRetrievalIndex: vi.fn(),
  disableDrive: vi.fn(),
  disableGitHub: vi.fn(),
}));

vi.mock('@bike4mind/database', () => ({
  dataLakeRepository: { name: 'dataLakes' },
  dataLakeBatchRepository: { name: 'batches' },
  dataLakeAccessGrantRepository: { name: 'grants' },
  fabFileRepository: { name: 'fabFiles' },
  fabFileChunkRepository: { name: 'chunks' },
}));
vi.mock('@bike4mind/fab-pipeline', () => ({ FabFileChunkSearchIndex: { name: 'index' } }));
vi.mock('@bike4mind/db-core', () => ({ selfHostOpenSearchEnabled: h.selfHost }));
vi.mock('@bike4mind/services', () => ({
  dataLakeService: { openSearchRetrievalIndex: h.openSearchRetrievalIndex },
}));
vi.mock('./lakeConfigAuditDb', () => ({
  lakeConfigAuditDb: { lakeConfigChangeEvents: 'events', adminSettings: 'settings' },
}));
vi.mock('../integrations/google/drive/common', () => ({ disableDriveConnectionForLake: h.disableDrive }));
vi.mock('../integrations/github/dataLake/githubLakeConnection', () => ({
  disableGitHubConnectionForLake: h.disableGitHub,
}));

import { buildArchiveLakeAdapters } from './archiveLakeAdapters';

const logger = { warn: vi.fn() };

describe('buildArchiveLakeAdapters', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.selfHost.mockReturnValue(false);
  });

  it('wires every repository archiveDataLake reads, with the audit adapters and the caller logger', () => {
    const adapters = buildArchiveLakeAdapters(logger);

    expect(adapters.db).toMatchObject({
      dataLakes: { name: 'dataLakes' },
      dataLakeAccessGrants: { name: 'grants' },
      batches: { name: 'batches' },
      fabFiles: { name: 'fabFiles' },
      fabFileChunks: { name: 'chunks' },
      lakeConfigChangeEvents: 'events',
      adminSettings: 'settings',
    });
    expect(adapters.logger).toBe(logger);
  });

  it('leaves the retrieval index unwired unless self-host OpenSearch is on', () => {
    expect(buildArchiveLakeAdapters(logger).retrievalIndex).toBeUndefined();

    h.selfHost.mockReturnValue(true);
    h.openSearchRetrievalIndex.mockReturnValue('port');
    expect(buildArchiveLakeAdapters(logger).retrievalIndex).toBe('port');
  });

  it('disables the lake connections by lake id', async () => {
    const adapters = buildArchiveLakeAdapters(logger);

    await adapters.disableDriveConnection?.({ dataLakeId: 'lake-1' });
    await adapters.disableGitHubConnection?.({ dataLakeId: 'lake-1' });

    expect(h.disableDrive).toHaveBeenCalledWith('lake-1');
    expect(h.disableGitHub).toHaveBeenCalledWith('lake-1');
  });
});
