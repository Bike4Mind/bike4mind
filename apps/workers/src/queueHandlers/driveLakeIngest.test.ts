import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestError } from '@bike4mind/utils';
import { BadRequestError as ServerBadRequestError } from '@bike4mind/server-utils/utils/errors';
import { DATA_LAKE_STATUSES, DocumentDateSource, StorageLimitError, hasAdminPermission } from '@bike4mind/common';

const storageRefusal = () =>
  new StorageLimitError('File size exceeds storage limit', {
    errorCode: 'storage_limit_exceeded',
    used_bytes: 0,
    limit_bytes: 1,
    requested_bytes: 2,
    owner: 'user',
  });

// Passthrough the wrapper so we drive the raw handler directly.
vi.mock('@bike4mind/server-utils/queueHandlers/utils', () => ({
  dispatchWithLogger: (fn: (...a: unknown[]) => unknown) => fn,
}));

const h = vi.hoisted(() => ({
  canStillManage: vi.fn(),
  // repos + collaborators
  connFindById: vi.fn(),
  updateHealth: vi.fn(),
  claimForSync: vi.fn(),
  releaseSyncClaim: vi.fn(),
  probeConnectedFolder: vi.fn(),
  updateSyncCursor: vi.fn(),
  lakeFindById: vi.fn(),
  lakeFind: vi.fn(),
  userFindById: vi.fn(),
  defineAbilitiesFor: vi.fn((..._args: unknown[]) => ({})),
  findAdminRoles: vi.fn(),
  userRepoFindById: vi.fn(),
  findByDriveConnectionIdInDataLake: vi.fn(),
  fabFileFindById: vi.fn(),
  pushTagsByFabFileId: vi.fn(),
  sessionsWithKnowledgeId: vi.fn(),
  sessionUpdate: vi.fn(),
  deleteFabFile: vi.fn(),
  changeStorageSize: vi.fn(),
  incrementCurrentStorage: vi.fn(),
  orgFindById: vi.fn(),
  // The real owner-aware quota gate, for the tests that pin which counter it reads.
  actualCheckForOwner: undefined as unknown as (...args: unknown[]) => Promise<void>,
  userSave: vi.fn(),
  removeFileFromLake: vi.fn(),
  recordLakeMembershipChange: vi.fn(),
  loadPrefixArmCandidateLakes: vi.fn(),
  findOtherLakeClaims: vi.fn(),
  recomputeLakeStats: vi.fn(),
  batchCreate: vi.fn(),
  batchFindById: vi.fn(),
  appendFiles: vi.fn(),
  incrementCounter: vi.fn(),
  setTotalFilesIfActive: vi.fn(),
  recordSkippedDriveFile: vi.fn(),
  recordSkip: vi.fn(),
  clearSkipSources: vi.fn(),
  pruneMissingSkips: vi.fn(),
  findDriveFileIdsByBatchId: vi.fn(),
  markUploaded: vi.fn(),
  adoptSyncClaim: vi.fn(),
  renewSyncClaim: vi.fn(),
  createFabFile: vi.fn(),
  upload: vi.fn(),
  walkFolder: vi.fn(),
  disableDriveConnectionForLake: vi.fn(),
  releaseDriveConnection: vi.fn(async () => true),
  getValidConnectionDriveAccessToken: vi.fn(async () => 'access-token'),
  fetchDriveFileContent: vi.fn(),
  listChanges: vi.fn(),
  getStartPageToken: vi.fn(),
  isDriveInvalidCursorError: vi.fn(),
  isUnderRoot: vi.fn(),
  finalizeBatchIfComplete: vi.fn(),
  sendToQueue: vi.fn(),
  assertLakeAdmission: vi.fn(),
  assertCanWriteDataLakeTags: vi.fn(),
  // Bypasses the real AdminSettingsCache singleton, which would otherwise persist whatever the
  // first call in this file resolved across every later test that shares the same test process.
  getSettingsMap: vi.fn(),
  checkStorageLimit: vi.fn(),
  // records the interleaving of manifest-append vs byte-upload to assert ordering
  order: [] as string[],
  // wider ordering record - user loads, uploads, carry-over writes, deletes - for the invariants that
  // are about WHEN a step runs relative to the others, not just that it ran
  timeline: [] as string[],
}));

vi.mock('@bike4mind/database/models/infra/admin/AdminRoleModel', () => ({
  adminRoleRepository: { findByIds: (ids: string[]) => h.findAdminRoles(ids) },
}));
vi.mock('@bike4mind/database', () => ({
  memoryLedgerRepository: { markSourceShredded: vi.fn().mockResolvedValue(0) },
  organizationRepository: {
    findById: (id: string) => h.orgFindById(id),
    incrementCurrentStorage: h.incrementCurrentStorage,
  },
  // Awaitable directly (the handler's own load) or via .session() (the refund inside a transaction).
  User: {
    findById: (id: string) => ({
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
        h.userFindById(id).then(resolve, reject),
      session: () => h.userFindById(id),
    }),
  },
  changeStorageSize: h.changeStorageSize,
  // The real one gives the quota read-modify-write conflict-checked isolation; here it just runs the
  // body, so the assertions are about WHICH document gets read and when.
  withTransaction: async (fn: (session: unknown) => Promise<unknown>) => fn('session'),
  // Backing stores the admission contract's enforcement lever (#1680) resolves from.
  adminSettingsRepository: { findAll: vi.fn(), findBySettingNames: vi.fn() },
  scopedSettingsRepository: { findOverrides: vi.fn() },
  dataLakeRepository: { findById: h.lakeFindById, find: h.lakeFind },
  dataLakeBatchRepository: {
    create: h.batchCreate,
    findById: h.batchFindById,
    appendFiles: h.appendFiles,
    incrementCounter: h.incrementCounter,
    setTotalFilesIfActive: h.setTotalFilesIfActive,
    recordSkippedDriveFile: h.recordSkippedDriveFile,
  },
  fabFileRepository: {
    findByDriveConnectionIdInDataLake: h.findByDriveConnectionIdInDataLake,
    findById: h.fabFileFindById,
    pushTagsByFabFileId: h.pushTagsByFabFileId,
    findDriveFileIdsByBatchId: h.findDriveFileIdsByBatchId,
    markUploaded: h.markUploaded,
  },
  fabFileChunkRepository: {},
  // The membership-audit repo the handler wires into every lake add/remove it drives.
  lakeMembershipChangeEventRepository: { record: vi.fn().mockResolvedValue({}) },
  lakeSkippedFileRepository: {
    recordSkip: h.recordSkip,
    clearSources: h.clearSkipSources,
    pruneMissing: h.pruneMissingSkips,
  },
  sessionRepository: { findAllWithKnowledgeId: h.sessionsWithKnowledgeId, update: h.sessionUpdate },
  userRepository: { findById: h.userRepoFindById },
  orgGoogleDriveConnectionRepository: {
    findById: h.connFindById,
    claimForSync: h.claimForSync,
    adoptSyncClaim: h.adoptSyncClaim,
    renewSyncClaim: h.renewSyncClaim,
    releaseSyncClaim: h.releaseSyncClaim,
    updateSyncCursor: h.updateSyncCursor,
    updateHealth: h.updateHealth,
  },
}));
// Only the two settings/quota reads this door gates on are stubbed; BadRequestError stays the
// real class so the door's own `instanceof` check still matches what these tests throw.
vi.mock('@bike4mind/utils', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  h.actualCheckForOwner = actual.checkStorageLimitForOwner as typeof h.actualCheckForOwner;
  return {
    ...actual,
    getSettingsMap: h.getSettingsMap,
    checkStorageLimitForOwner: h.checkStorageLimit,
  };
});
vi.mock('@bike4mind/services', () => ({
  dataLakeService: {
    createDataLakeFallbackTagger: () => async (tags: unknown) => tags,
    removeFileFromLake: h.removeFileFromLake,
    recordLakeMembershipChange: h.recordLakeMembershipChange,
    loadPrefixArmCandidateLakes: h.loadPrefixArmCandidateLakes,
    // The gate itself is the seam these tests drive; its two-arm resolution is unit-tested beside
    // its source (prefixArmMembership.test.ts). `hasOtherLakeClaim` is the real one-liner.
    findOtherLakeClaims: h.findOtherLakeClaims,
    hasOtherLakeClaim: (claims: { metaTagNames: string[]; prefixArmLakes: unknown[] }) =>
      claims.metaTagNames.length > 0 || claims.prefixArmLakes.length > 0,
    recomputeLakeStats: h.recomputeLakeStats,
    assertLakeAdmission: h.assertLakeAdmission,
    assertCanWriteDataLakeTags: h.assertCanWriteDataLakeTags,
  },
  fabFilesService: { deleteFabFile: h.deleteFabFile },
}));
// The heavy barrel stays stubbed, but acceptDocumentDate is kept REAL: driveDocumentVintage routes
// its candidate through it on purpose, so a stub here would fake away the plausibility window and
// let this suite pass on a vintage the ingest would actually refuse.
vi.mock('@bike4mind/fab-pipeline', async importOriginal => ({
  FabFileChunkSearchIndex: {},
  acceptDocumentDate: (await importOriginal<typeof import('@bike4mind/fab-pipeline')>()).acceptDocumentDate,
}));
// storageCharge reads these through their model subpaths; it gets the same stand-ins.
// lakeMembershipAuditDb imports these by subpath, so the root mock above does not cover them.
vi.mock('@bike4mind/database/models/ai/LakeMembershipChangeEventModel', () => ({
  lakeMembershipChangeEventRepository: { create: vi.fn() },
}));
vi.mock('@bike4mind/database/models/ai/MemoryLedgerEventModel', async () => ({
  memoryLedgerRepository: (await import('@bike4mind/database')).memoryLedgerRepository,
}));
vi.mock('@bike4mind/database/models/auth/UserModel', async () => {
  const db = await import('@bike4mind/database');
  return { User: db.User, changeStorageSize: db.changeStorageSize };
});
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', async () => ({
  organizationRepository: (await import('@bike4mind/database')).organizationRepository,
}));
vi.mock('@bike4mind/database/models/content/FabFileModel', () => ({ FabFile: {} }));
vi.mock('@bike4mind/db-core', () => ({ selfHostOpenSearchEnabled: () => false }));
vi.mock('@bike4mind/server-utils/managers/fabFileManager', () => ({ createFabFile: h.createFabFile }));
vi.mock('@bike4mind/server-utils/auth/ability', () => ({
  default: (...args: unknown[]) => h.defineAbilitiesFor(...args),
}));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({ getFilesStorage: () => ({ upload: h.upload }) }));
// common.ts reads Config at import (needs a real SST Resource), so importOriginal crashes: take the real
// isTerminalDriveGrantError from its Config-free module instead.
vi.mock('@bike4mind/server-utils/integrations/google/drive/common', async () => ({
  getValidConnectionDriveAccessToken: h.getValidConnectionDriveAccessToken,
  disableDriveConnectionForLake: h.disableDriveConnectionForLake,
  releaseDriveConnection: h.releaseDriveConnection,
  isTerminalDriveGrantError: (
    await vi.importActual<typeof import('@bike4mind/server-utils/integrations/google/drive/driveGrantErrors')>(
      '@bike4mind/server-utils/integrations/google/drive/driveGrantErrors'
    )
  ).isTerminalDriveGrantError,
}));
// isFolder/isValidDriveFolderId etc. stay real (classifyDriveChanges depends on the real isFolder),
// and so does isDriveRateLimitError - the throttle deferrals below are exactly the behaviour a
// stubbed predicate would fake away. Only the network-touching calls are mocked.
vi.mock('@bike4mind/server-utils/integrations/google/drive/driveClient', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/server-utils/integrations/google/drive/driveClient')>();
  return {
    ...actual,
    // Echoes the token so a test can tell which credential built the client a call received.
    createDriveClient: (token: string) => ({ token }),
    listChanges: h.listChanges,
    getStartPageToken: h.getStartPageToken,
    isDriveInvalidCursorError: h.isDriveInvalidCursorError,
    probeConnectedFolder: h.probeConnectedFolder,
  };
});
// Mocks only the network-touching calls; keeps the real DriveWalkTimeBudgetExceededError export so
// tests and the handler agree on the class an `instanceof` check below is testing against.
vi.mock('@bike4mind/server-utils/integrations/google/drive/driveContent', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/server-utils/integrations/google/drive/driveContent')>(
    '@bike4mind/server-utils/integrations/google/drive/driveContent'
  );
  return {
    ...actual,
    walkFolder: h.walkFolder,
    fetchDriveFileContent: h.fetchDriveFileContent,
    isUnderRoot: h.isUnderRoot,
  };
});
vi.mock('@bike4mind/server-utils/dataLakes/dataLakeBatchProgress', () => ({
  finalizeBatchIfComplete: h.finalizeBatchIfComplete,
}));
vi.mock('@bike4mind/server-utils/utils/sqs', () => ({ sendToQueue: h.sendToQueue }));
vi.mock('@bike4mind/server-utils/dataLakes/authorizeLakeConnectorAccess', () => ({
  connectingUserCanStillManage: h.canStillManage,
}));
vi.mock('sst', () => ({ Resource: { driveLakeIngestQueue: { url: 'ingest-queue-url' } } }));

import {
  dispatch,
  hasDriveFileChanged,
  classifyDriveChanges,
  MAX_INGEST_REDRIVES,
  MAX_INGEST_SLICES,
} from './driveLakeIngest';
import { MAX_INGEST_CANDIDATES } from '@bike4mind/server-utils/integrations/google/drive/driveIngestLimits';
import { DriveWalkTimeBudgetExceededError } from '@bike4mind/server-utils/integrations/google/drive/driveContent';
import { REJECTED_DRIVE_TOKEN_MESSAGE } from '@bike4mind/server-utils/integrations/google/drive/driveClient';

const logger = { warn: vi.fn(), error: vi.fn(), log: vi.fn(), info: vi.fn(), updateMetadata: vi.fn() } as never;
const makeEvent = (body: unknown) => ({ Records: [{ body: JSON.stringify(body) }] }) as never;
let deletedRowStamp: { organizationId?: string } = { organizationId: 'org1' };

const run = (body: Record<string, unknown> = { connectionId: 'conn1' }, context: unknown = {}) =>
  dispatch(makeEvent(body), context as never, logger);

/**
 * A Lambda context that reports plenty of time until the loop has started `files` of them, then almost
 * none - so a test drives the deadline guard deterministically instead of waiting on a real clock. The
 * guard is consulted before EVERY file, the first one included, so exactly `files` reads return a
 * healthy budget before the guard trips.
 */
const contextAllowingFiles = (files: number) => {
  let reads = 0;
  return { getRemainingTimeInMillis: () => (reads++ < files ? 600_000 : 1_000) };
};

/** A Lambda context reporting no budget at all - the guard trips before the very first file. */
const contextWithNoBudget = () => ({ getRemainingTimeInMillis: () => 1_000 });

const okBytes = (n = 10) => ({ ok: true as const, bytes: Buffer.alloc(n), mimeType: 'text/plain' });

/**
 * Seed the connection's stored lake members. Feeds both the reconcile's diff query AND the per-id
 * re-read the retire path does after its unpick, so a fixture cannot accidentally describe a file
 * that the diff sees but the retire gate does not.
 */
const setExisting = (docs: Record<string, unknown>[]) => {
  h.findByDriveConnectionIdInDataLake.mockResolvedValue(docs);
  h.fabFileFindById.mockImplementation(async (id: string) => docs.find(doc => doc.id === id) ?? null);
};

describe('driveLakeIngest consumer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.order.length = 0;
    h.timeline.length = 0;
    h.connFindById.mockResolvedValue({
      id: 'conn1',
      targetDataLakeId: 'lake1',
      connectedBy: 'user1',
      organizationId: 'org1',
      driveFolderId: 'FOLDER',
    });
    // claimForSync/adoptSyncClaim/renewSyncClaim all return the freshly-minted or -rotated claim
    // token (or null on failure) rather than a bare boolean - see
    // OrgGoogleDriveConnection.ingestClaimToken.
    h.canStillManage.mockResolvedValue(true);
    h.claimForSync.mockResolvedValue('token-claim');
    h.adoptSyncClaim.mockResolvedValue('token-adopt');
    h.renewSyncClaim.mockResolvedValue('token-renew');
    h.findDriveFileIdsByBatchId.mockResolvedValue([]);
    h.markUploaded.mockResolvedValue(undefined);
    h.setTotalFilesIfActive.mockResolvedValue(null);
    h.recordSkippedDriveFile.mockResolvedValue(true);
    h.recordSkip.mockResolvedValue(undefined);
    h.clearSkipSources.mockResolvedValue(0);
    h.pruneMissingSkips.mockResolvedValue(0);
    // A successful release returns the healed doc; null means the claim was taken away first.
    h.releaseSyncClaim.mockResolvedValue({ id: 'conn1', status: 'connected' });
    h.lakeFindById.mockResolvedValue({
      id: 'lake1',
      status: 'active',
      datalakeTag: 'lake-tag',
      fileTagPrefix: 'demo:',
      createdByUserId: 'creator1',
      organizationId: 'org1', // matches the default connection's owner (org1)
    });
    // A FRESH document per load, recorded, so a test can prove the quota deduction re-reads the user
    // after the uploads instead of reusing the one the handler loaded for its ability check.
    h.userFindById.mockImplementation(async (id: string) => {
      h.timeline.push(`user-load:${id}`);
      return { id, loadedAt: h.timeline.length, save: h.userSave };
    });
    h.userRepoFindById.mockImplementation(async (id: string) => ({ id }));
    setExisting([]);
    h.removeFileFromLake.mockResolvedValue(undefined);
    h.recordLakeMembershipChange.mockResolvedValue(undefined);
    h.lakeFind.mockResolvedValue([]);
    h.loadPrefixArmCandidateLakes.mockResolvedValue([]);
    // Default: no other lake holds the copy, so the retire is free to delete it outright.
    h.findOtherLakeClaims.mockResolvedValue({ metaTagNames: [], prefixArmLakes: [] });
    h.sessionsWithKnowledgeId.mockResolvedValue([]);
    h.sessionUpdate.mockImplementation(async () => void h.timeline.push('session-link'));
    h.pushTagsByFabFileId.mockImplementation(async () => void h.timeline.push('push-tags'));
    h.userSave.mockResolvedValue(undefined);
    h.changeStorageSize.mockResolvedValue(undefined);
    h.incrementCurrentStorage.mockResolvedValue(undefined);
    h.orgFindById.mockImplementation(async (id: string) => ({ id, currentStorageSize: 0 }));
    deletedRowStamp = { organizationId: 'org1' };
    // The default retire outcome: a full delete that reclaims the stale copy's bytes.
    h.deleteFabFile.mockImplementation(async (_userId, params, adapter) => {
      h.timeline.push(`delete:${params.id}`);
      // An org lake's rows are stamped with, and refunded to, the lake's org.
      await adapter.onDeleteComplete?.({ id: params.id, userId: _userId, ...deletedRowStamp }, 100);
      return { action: 'deleted' };
    });
    h.recomputeLakeStats.mockResolvedValue({ fileCount: 0, totalSizeBytes: 0, totalChunkedChars: 0 });
    h.batchCreate.mockResolvedValue({ id: 'batch1' });
    h.batchFindById.mockResolvedValue({
      id: 'batch1',
      totalFiles: 0,
      vectorizedFiles: 0,
      failedFiles: 0,
      skippedFiles: 0,
    });
    h.appendFiles.mockImplementation(async () => void h.order.push('append'));
    h.incrementCounter.mockResolvedValue(null);
    h.upload.mockImplementation(async () => {
      h.order.push('upload');
      h.timeline.push('upload');
    });
    let n = 0;
    h.createFabFile.mockImplementation(async () => ({ id: `ff${++n}` }));
    // Full-walk mode is the default across the existing suite (no connection carries a syncCursor
    // unless a test sets one), so these only matter for the incremental-sync tests below.
    h.getStartPageToken.mockResolvedValue('start-token-1');
    h.isDriveInvalidCursorError.mockReturnValue(false);
    h.isUnderRoot.mockResolvedValue(true);
    h.probeConnectedFolder.mockResolvedValue({ reachable: true });
    h.updateSyncCursor.mockResolvedValue({ id: 'conn1' });
    // vi.clearAllMocks() (above) clears call history but NOT a standing mockRejectedValue - reset the
    // admission gate to its happy-path default so a later test's own rejection can't leak forward into
    // whichever test runs next in file order.
    h.assertLakeAdmission.mockResolvedValue(undefined);
    // Same leak risk as assertLakeAdmission above: reset the origin gate to its happy-path default
    // so one test's rejection cannot bleed into whichever test runs next in file order.
    h.assertCanWriteDataLakeTags.mockResolvedValue(undefined);
    // Empty map -> MaxFileSize falls back to its coded default (30 MB), and a permissive user ->
    // checkStorageLimit falls back to its 1000 MB default too - both well above every fixture's
    // byte size below, so neither new gate fires unless a test overrides it.
    h.getSettingsMap.mockResolvedValue({});
    h.checkStorageLimit.mockResolvedValue(undefined);
  });

  it('is a cheap no-op when the claim is lost and there is nothing in flight to defer behind', async () => {
    h.claimForSync.mockResolvedValue(null);
    // Default connection has no 'syncing' status, so this is a duplicate/errored case, not a genuine
    // second sync - drop it (do not re-enqueue) and do not release a claim it does not own.
    await run();
    expect(h.walkFolder).not.toHaveBeenCalled();
    expect(h.batchCreate).not.toHaveBeenCalled();
    expect(h.releaseSyncClaim).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('defers a genuine second sync (re-enqueue with delay) when a real run is in flight', async () => {
    h.claimForSync.mockResolvedValue(null);
    h.connFindById.mockResolvedValue({
      id: 'conn1',
      status: 'syncing', // another run genuinely holds the claim
      targetDataLakeId: 'lake1',
      connectedBy: 'user1',
      organizationId: 'org1',
      driveFolderId: 'FOLDER',
    });

    await run();

    expect(h.sendToQueue).toHaveBeenCalledWith(
      'ingest-queue-url',
      { connectionId: 'conn1', redriveCount: 1 },
      expect.any(Number)
    );
    expect(h.walkFolder).not.toHaveBeenCalled();
  });

  it('stops deferring once the redrive bound is hit (cannot spin)', async () => {
    h.claimForSync.mockResolvedValue(null);
    h.connFindById.mockResolvedValue({
      id: 'conn1',
      status: 'syncing',
      targetDataLakeId: 'lake1',
      connectedBy: 'user1',
      organizationId: 'org1',
      driveFolderId: 'FOLDER',
    });

    await run({ connectionId: 'conn1', redriveCount: 99 });

    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('appends each manifest entry BEFORE its bytes are uploaded', async () => {
    h.walkFolder.mockResolvedValue([
      { id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' },
      { id: 'd2', name: 'b.txt', mimeType: 'text/plain', relativePath: 'b.txt' },
    ]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());

    await run();

    // Manifest entry must precede the upload for every file, or the objectCreated -> chunk ->
    // vectorize claims race an empty `files` array and the batch never finalizes.
    expect(h.order).toEqual(['append', 'upload', 'append', 'upload']);
    expect(h.batchCreate).toHaveBeenCalledWith(expect.objectContaining({ totalFiles: 2 }));
  });

  // The one membership write that does NOT go through addFileToLake: this door bakes the lake's
  // meta-tag straight into createFabFile's initial tags, so there is no FabFile for that door to
  // gate on and its event has to be recorded by hand here. Nothing else pins that wiring.
  it('records an `added` event with connector origin for each newly ingested file', async () => {
    h.walkFolder.mockResolvedValue([
      { id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' },
      { id: 'd2', name: 'b.txt', mimeType: 'text/plain', relativePath: 'b.txt' },
    ]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());

    await run();

    expect(h.recordLakeMembershipChange).toHaveBeenCalledTimes(2);
    for (const fabFileId of ['ff1', 'ff2']) {
      expect(h.recordLakeMembershipChange).toHaveBeenCalledWith(
        expect.objectContaining({
          lake: expect.objectContaining({ id: 'lake1' }),
          fabFileId,
          action: 'added',
          origin: 'connector',
        }),
        expect.anything()
      );
    }
  });

  // driveDocumentVintage has its own unit tests, but nothing pinned that this dispatch actually
  // SPREADS it into the create payload (#3048). Dropping the spread loses the vintage for every
  // Drive-authored file silently - the ingest succeeds and the passage header just renders undated.
  it('carries the Drive vintage pair into createFabFile for a Drive-authored file', async () => {
    h.walkFolder.mockResolvedValue([
      {
        id: 'd1',
        name: 'Quarterly review',
        mimeType: 'application/vnd.google-apps.document',
        relativePath: 'Quarterly review',
        createdTime: '2019-03-04T09:15:00.000Z',
      },
    ]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());

    await run();

    expect(h.createFabFile).toHaveBeenCalledWith(
      expect.objectContaining({
        driveFileId: 'd1',
        documentDate: new Date('2019-03-04T09:15:00.000Z'),
        documentDateSource: DocumentDateSource.DRIVE_CREATED,
      }),
      expect.anything()
    );
  });

  // The Editors gate, asserted at the dispatch rather than only on the helper: for an uploaded
  // binary `createdTime` is the UPLOAD time, which is exactly the ingestion-time-as-vintage
  // mistake this field exists to avoid. Its real vintage comes from chunking its own metadata.
  it('sends no vintage for an uploaded binary, whose createdTime is only its upload time', async () => {
    h.walkFolder.mockResolvedValue([
      {
        id: 'd1',
        name: 'scan.pdf',
        mimeType: 'application/pdf',
        relativePath: 'scan.pdf',
        createdTime: '2019-03-04T09:15:00.000Z',
      },
    ]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());

    await run();

    const payload = h.createFabFile.mock.calls[0][0] as Record<string, unknown>;
    expect(payload.documentDate).toBeUndefined();
    expect(payload.documentDateSource).toBeUndefined();
  });

  it('skips an oversized file before fetching it and counts it into skippedFiles', async () => {
    h.walkFolder.mockResolvedValue([
      { id: 'big', name: 'huge.pdf', mimeType: 'application/pdf', relativePath: 'huge.pdf', size: 200 * 1024 * 1024 },
      { id: 'ok', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' },
    ]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());

    await run();

    // The oversized candidate is never downloaded, but it IS accounted so totalFiles stays reachable.
    expect(h.fetchDriveFileContent).toHaveBeenCalledTimes(1);
    expect(h.fetchDriveFileContent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: 'ok' }));
    expect(h.recordSkippedDriveFile).toHaveBeenCalledWith('batch1', 'big');
    expect(h.upload).toHaveBeenCalledTimes(1);
  });

  it('refuses a file at or over the admin MaxFileSize and continues the batch', async () => {
    // The gate is `bytes.length >= maxFileSize` - exactly at the limit must refuse, not just over it.
    h.getSettingsMap.mockResolvedValueOnce({ MaxFileSize: '1' }); // 1 MiB = 1,048,576 bytes
    h.walkFolder.mockResolvedValue([
      { id: 'file-1', name: 'at-limit.txt', mimeType: 'text/plain', relativePath: 'at-limit.txt' },
      { id: 'file-2', name: 'under-limit.txt', mimeType: 'text/plain', relativePath: 'under-limit.txt' },
    ]);
    h.fetchDriveFileContent.mockResolvedValueOnce(okBytes(1024 * 1024)).mockResolvedValueOnce(okBytes(1024 * 1024 - 1));

    await run();

    expect(h.recordSkippedDriveFile).toHaveBeenCalledWith('batch1', 'file-1');
    expect(h.upload).toHaveBeenCalledTimes(1);
    expect(h.createFabFile).toHaveBeenCalledTimes(1);
    expect(h.createFabFile).toHaveBeenCalledWith(expect.objectContaining({ driveFileId: 'file-2' }), expect.anything());
  });

  it('skips a file over the admin MaxFileSize before fetching it, using the Drive-reported size', async () => {
    h.getSettingsMap.mockResolvedValueOnce({ MaxFileSize: '1' }); // 1 MiB = 1,048,576 bytes
    h.walkFolder.mockResolvedValue([
      { id: 'file-1', name: 'big.txt', mimeType: 'text/plain', relativePath: 'big.txt', size: 2 * 1024 * 1024 },
      { id: 'file-2', name: 'small.txt', mimeType: 'text/plain', relativePath: 'small.txt', size: 100 },
    ]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());

    await run();

    expect(h.fetchDriveFileContent).toHaveBeenCalledTimes(1);
    expect(h.fetchDriveFileContent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: 'file-2' }));
    expect(h.recordSkippedDriveFile).toHaveBeenCalledWith('batch1', 'file-1');
    expect(h.upload).toHaveBeenCalledTimes(1);
  });

  it('skips a file that exceeds the storage quota and continues the batch', async () => {
    h.walkFolder.mockResolvedValue([
      { id: 'file-1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' },
      { id: 'file-2', name: 'b.txt', mimeType: 'text/plain', relativePath: 'b.txt' },
    ]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());
    h.checkStorageLimit.mockRejectedValueOnce(storageRefusal()).mockResolvedValueOnce(undefined);

    await run();

    // Checked against the lake's org (the file's owner-to-be), with the connecting user as the fallback.
    expect(h.checkStorageLimit).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org1', user: expect.objectContaining({ id: 'user1' }) }),
      10,
      expect.any(Function)
    );
    expect(h.recordSkippedDriveFile).toHaveBeenCalledWith('batch1', 'file-1');
    // The refused file is never uploaded or persisted as a FabFile - only the accepted one is.
    expect(h.upload).toHaveBeenCalledTimes(1);
    expect(h.createFabFile).toHaveBeenCalledTimes(1);
    expect(h.createFabFile).toHaveBeenCalledWith(expect.objectContaining({ driveFileId: 'file-2' }), expect.anything());
  });

  it('accumulates bytes already uploaded this run, so two files that each pass alone together overshoot quota', async () => {
    // Each file is under quota on its own against the stale start-of-run snapshot; only together,
    // via the accumulator, do they exceed it.
    h.walkFolder.mockResolvedValue([
      { id: 'file-1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' },
      { id: 'file-2', name: 'b.txt', mimeType: 'text/plain', relativePath: 'b.txt' },
    ]);
    h.fetchDriveFileContent.mockResolvedValueOnce(okBytes(600)).mockResolvedValueOnce(okBytes(500));
    h.checkStorageLimit.mockImplementation(async (_user, size: number) => {
      if (size > 1000) throw storageRefusal();
    });

    await run();

    expect(h.checkStorageLimit).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ organizationId: 'org1' }),
      600,
      expect.any(Function)
    );
    // 600 already accepted plus this file's 500 - refused only because of the accumulator, since
    // 500 alone is well under the 1000 quota used by the mock above.
    expect(h.checkStorageLimit).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ organizationId: 'org1' }),
      1100,
      expect.any(Function)
    );
    expect(h.recordSkippedDriveFile).toHaveBeenCalledWith('batch1', 'file-2');
    expect(h.upload).toHaveBeenCalledTimes(1);
    expect(h.createFabFile).toHaveBeenCalledTimes(1);
    expect(h.createFabFile).toHaveBeenCalledWith(expect.objectContaining({ driveFileId: 'file-1' }), expect.anything());
  });

  it('rethrows a non-BadRequestError from the quota check rather than counting a skip', async () => {
    h.walkFolder.mockResolvedValue([{ id: 'file-1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());
    h.checkStorageLimit.mockRejectedValueOnce(new Error('connection lost'));

    await expect(run()).rejects.toThrow('connection lost');
    expect(h.recordSkippedDriveFile).not.toHaveBeenCalled();
  });

  it('rethrows a non-quota error from the org quota check rather than recording a quota skip', async () => {
    h.walkFolder.mockResolvedValue([{ id: 'file-1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());
    h.checkStorageLimit.mockRejectedValueOnce(new Error('connection reset'));

    await expect(run()).rejects.toThrow('connection reset');
    expect(h.recordSkippedDriveFile).not.toHaveBeenCalled();
    expect(h.createFabFile).not.toHaveBeenCalled();
  });

  it("refuses a file at the lake's ORG limit, reading the org counter and not the user's", async () => {
    h.checkStorageLimit.mockImplementation(h.actualCheckForOwner);
    // A zero-byte org limit refuses everything; the user's own limit is the roomy default, so only an
    // org-aware gate can refuse.
    h.orgFindById.mockResolvedValue({ id: 'org1', currentStorageSize: 0, storageLimit: 0 });
    h.userFindById.mockImplementation(async (id: string) => ({ id, currentStorageSize: 0, save: h.userSave }));
    h.walkFolder.mockResolvedValue([{ id: 'file-1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes(10));

    await run();

    expect(h.orgFindById).toHaveBeenCalledWith('org1');
    expect(h.recordSkippedDriveFile).toHaveBeenCalledWith('batch1', 'file-1');
    expect(h.createFabFile).not.toHaveBeenCalled();
  });

  it('credits bytes a same-run duplicate retire already reclaimed against a later quota check', async () => {
    // d1 has a stale duplicate copy retired by the step-4b sweep (100 bytes, per the default
    // deleteFabFile mock) before the loop reaches d2. d2's check must be credited that reclaim, or
    // it is still refused against a snapshot that counts bytes already deleted this run.
    h.walkFolder.mockResolvedValue([
      { id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' },
      { id: 'd2', name: 'b.txt', mimeType: 'text/plain', relativePath: 'b.txt' },
    ]);
    setExisting([
      {
        id: 'ff-older',
        driveFileId: 'd1',
        userId: 'user1',
        createdAt: '2026-01-01T00:00:00.000Z',
        tags: [{ name: 'lake-tag' }],
      },
      {
        id: 'ff-newest',
        driveFileId: 'd1',
        userId: 'user1',
        createdAt: '2026-02-01T00:00:00.000Z',
        tags: [{ name: 'lake-tag' }],
      },
    ]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes(300));
    h.checkStorageLimit.mockImplementation(async (_user, size: number) => {
      if (size > 250) throw storageRefusal();
    });

    await run();

    // Without the 100-byte credit this would be called with 300, which the mock above refuses.
    expect(h.checkStorageLimit).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org1' }),
      200,
      expect.any(Function)
    );
    expect(h.recordSkippedDriveFile).not.toHaveBeenCalledWith('batch1', 'd2');
    expect(h.createFabFile).toHaveBeenCalledWith(expect.objectContaining({ driveFileId: 'd2' }), expect.anything());
  });

  it('ingests only the genuinely-new file, skipping one already in the lake (unchanged)', async () => {
    h.walkFolder.mockResolvedValue([
      { id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' },
      { id: 'd2', name: 'b.txt', mimeType: 'text/plain', relativePath: 'b.txt' },
    ]);
    // d1 is already ingested with no md5/modifiedTime; the walked d1 also carries none, so it is
    // UNCHANGED (not an update) and must be skipped. d2 is new.
    setExisting([{ id: 'ff-d1', driveFileId: 'd1' }]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());

    await run();

    expect(h.batchCreate).toHaveBeenCalledWith(expect.objectContaining({ totalFiles: 1 }));
    expect(h.createFabFile).toHaveBeenCalledTimes(1);
    expect(h.createFabFile).toHaveBeenCalledWith(expect.objectContaining({ driveFileId: 'd2' }), expect.anything());
    expect(h.removeFileFromLake).not.toHaveBeenCalled();
  });

  it('creates no batch and releases the claim when nothing has changed', async () => {
    h.walkFolder.mockResolvedValue([{ id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }]);
    setExisting([{ id: 'ff-d1', driveFileId: 'd1' }]);

    await run();

    expect(h.batchCreate).not.toHaveBeenCalled();
    expect(h.removeFileFromLake).not.toHaveBeenCalled();
    // The dominant poll outcome, so it must stay cheap: nothing is retired, so the retire gate's
    // candidate-lake lookup is never resolved at all.
    expect(h.loadPrefixArmCandidateLakes).not.toHaveBeenCalled();
    expect(h.releaseSyncClaim).toHaveBeenCalledWith('conn1', 'token-claim', null);
  });

  it('re-ingests an EDITED file: recreates it fresh, THEN unpicks and fully deletes the stale copy', async () => {
    // Same driveFileId, but the Drive md5 moved -> the stored copy is stale.
    h.walkFolder.mockResolvedValue([
      { id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt', md5Checksum: 'NEW' },
    ]);
    setExisting([
      { id: 'ff-old', driveFileId: 'd1', userId: 'user1', driveMd5Checksum: 'OLD', tags: [{ name: 'lake-tag' }] },
    ]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());

    await run();

    // The fresh copy is created and uploaded FIRST; only then is the superseded copy retired.
    expect(h.createFabFile).toHaveBeenCalledWith(
      expect.objectContaining({ driveFileId: 'd1', driveMd5Checksum: 'NEW' }),
      expect.anything()
    );
    expect(h.order).toEqual(['append', 'upload']);
    // Per-lake unpick FIRST, then the full delete - never a bare deletedAt stamp, which every other
    // lake's read path would honour too.
    expect(h.removeFileFromLake).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'ff-old',
      expect.anything(),
      { origin: 'connector' }
    );
    // The full delete reaps chunks / search index / session links / S3 / quota, unlike a soft-delete.
    expect(h.deleteFabFile).toHaveBeenCalledTimes(1);
    expect(h.deleteFabFile).toHaveBeenCalledWith('user1', { id: 'ff-old' }, expect.anything());
    // Reclaimed bytes come off the retired row's own owner.
    expect(h.incrementCurrentStorage).toHaveBeenCalledWith('org1', -100, 'session');
    expect(h.changeStorageSize).not.toHaveBeenCalled();
    expect(h.recomputeLakeStats).toHaveBeenCalledTimes(1);
    expect(h.batchCreate).toHaveBeenCalledWith(expect.objectContaining({ totalFiles: 1 }));
  });

  it('gates the hard delete on the POST-unpick tags, the row owner, and this run candidate lakes', async () => {
    // What the gate is asked matters as much as how it answers. It must see the tags that SURVIVE the
    // unpick (re-read from the row, not the pre-unpick copy the diff produced), the RETIRED row's own
    // owner (the prefix arm is owner-anchored), and the lake being left - with the run's pre-resolved
    // candidate lakes threaded through so it is not a query per retire.
    h.walkFolder.mockResolvedValue([
      { id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt', md5Checksum: 'NEW' },
    ]);
    const candidates = [{ id: 'lake-b', createdByUserId: 'owner-alice', fileTagPrefix: 'acme:' }];
    h.loadPrefixArmCandidateLakes.mockResolvedValue(candidates);
    setExisting([
      {
        id: 'ff-old',
        driveFileId: 'd1',
        userId: 'owner-alice',
        driveMd5Checksum: 'OLD',
        // Post-unpick state: this lake's own tag is already gone, the hand-applied one survives.
        tags: [{ name: 'acme:q3' }],
      },
    ]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());

    await run();

    expect(h.findOtherLakeClaims).toHaveBeenCalledWith(
      { userId: 'owner-alice', tagNames: ['acme:q3'] },
      expect.objectContaining({ id: 'lake1', datalakeTag: 'lake-tag' }),
      expect.objectContaining({ candidateLakes: candidates })
    );
    // Owners are resolved once for the whole run, not per retire.
    expect(h.loadPrefixArmCandidateLakes).toHaveBeenCalledTimes(1);
    expect(h.loadPrefixArmCandidateLakes).toHaveBeenCalledWith(
      expect.arrayContaining(['user1', 'owner-alice']),
      expect.anything()
    );
  });

  it('does NOT delete a superseded copy that another lake also holds - only unpicks it (P1)', async () => {
    // A file curated into a SECOND lake by hand must not be evicted from it by this poll. `deletedAt`
    // is filtered by every lake's read path, so a blanket soft-delete would silently shrink lake B.
    h.walkFolder.mockResolvedValue([
      { id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt', md5Checksum: 'NEW' },
    ]);
    setExisting([
      {
        id: 'ff-old',
        driveFileId: 'd1',
        userId: 'user1',
        driveMd5Checksum: 'OLD',
        tags: [{ name: 'lake-tag' }, { name: 'datalake:handbuilt-b' }],
      },
    ]);
    h.findOtherLakeClaims.mockResolvedValue({ metaTagNames: ['datalake:handbuilt-b'], prefixArmLakes: [] });
    h.fetchDriveFileContent.mockResolvedValue(okBytes());

    await run();

    // Leaves the Drive lake, keeps living in lake B.
    expect(h.removeFileFromLake).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'ff-old',
      expect.anything(),
      { origin: 'connector' }
    );
    expect(h.deleteFabFile).not.toHaveBeenCalled();
    expect(h.changeStorageSize).not.toHaveBeenCalled();
    expect(h.incrementCurrentStorage).not.toHaveBeenCalled();
    // Nothing is carried over either: the copy survives holding its own links and tags, so attaching
    // the replacement alongside it would put the same document in a notebook twice.
    expect(h.sessionUpdate).not.toHaveBeenCalled();
    expect(h.pushTagsByFabFileId).not.toHaveBeenCalled();
    // The replacement is still ingested - lake A is up to date either way.
    expect(h.createFabFile).toHaveBeenCalledWith(
      expect.objectContaining({ driveFileId: 'd1', driveMd5Checksum: 'NEW' }),
      expect.anything()
    );
  });

  it('does NOT delete a copy claimed only through another lake PREFIX arm (no meta-tag) (B1)', async () => {
    // The membership predicate is two-armed, and a file a human curated into lake B via lake B's
    // fileTagPrefix carries NO `datalake:` tag for it. A meta-tag-only gate reads that as "nobody else
    // wants this" and hard-deletes a full member out of lake B, unrecoverably.
    h.walkFolder.mockResolvedValue([
      { id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt', md5Checksum: 'NEW' },
    ]);
    setExisting([
      {
        id: 'ff-old',
        driveFileId: 'd1',
        userId: 'owner-alice',
        driveMd5Checksum: 'OLD',
        tags: [{ name: 'lake-tag' }, { name: 'acme:q3' }],
      },
    ]);
    h.findOtherLakeClaims.mockResolvedValue({
      metaTagNames: [],
      prefixArmLakes: [{ id: 'lake-b', createdByUserId: 'owner-alice', fileTagPrefix: 'acme:' }],
    });
    h.fetchDriveFileContent.mockResolvedValue(okBytes());

    await run();

    expect(h.deleteFabFile).not.toHaveBeenCalled();
    expect(h.changeStorageSize).not.toHaveBeenCalled();
    expect(h.incrementCurrentStorage).not.toHaveBeenCalled();
  });

  it.each([
    ['a direct user share', { users: [{ userId: 'bob', permissions: 'read' }] }],
    ['a group share', { groups: [{ groupId: 'g1', permissions: 'read' }] }],
    ['isGlobalRead', { isGlobalRead: true }],
  ])('does NOT delete a superseded copy carrying %s - only unpicks it', async (_label, share) => {
    // The delete is global, so it would take the share vector with it. The replacement is minted for
    // connection.connectedBy alone and carries no shares, so the sharee would be left with a notebook
    // reference getAccessibleFiles silently drops - a loss of access with no signal and no recovery.
    h.walkFolder.mockResolvedValue([
      { id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt', md5Checksum: 'NEW' },
    ]);
    setExisting([
      {
        id: 'ff-old',
        driveFileId: 'd1',
        userId: 'user1',
        driveMd5Checksum: 'OLD',
        tags: [{ name: 'lake-tag' }],
        ...share,
      },
    ]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());

    await run();

    // Leaves the Drive lake; the sharee keeps reading the pre-edit copy.
    expect(h.removeFileFromLake).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'ff-old',
      expect.anything(),
      { origin: 'connector' }
    );
    expect(h.deleteFabFile).not.toHaveBeenCalled();
    expect(h.changeStorageSize).not.toHaveBeenCalled();
    expect(h.incrementCurrentStorage).not.toHaveBeenCalled();
    // Same as the other-lake branch: the copy survives holding its own links and tags, so carrying
    // them onto the replacement would put the same document in a notebook twice.
    expect(h.sessionUpdate).not.toHaveBeenCalled();
    expect(h.pushTagsByFabFileId).not.toHaveBeenCalled();
    // Lake A still gets the fresh copy.
    expect(h.createFabFile).toHaveBeenCalledWith(
      expect.objectContaining({ driveFileId: 'd1', driveMd5Checksum: 'NEW' }),
      expect.anything()
    );
  });

  it('still deletes a superseded copy whose share arrays are present but EMPTY', async () => {
    // The gate keys on a real grant, not on the fields existing - an empty users/groups array is the
    // default shape on every FabFile, so treating presence as a claim would disable the delete branch.
    h.walkFolder.mockResolvedValue([
      { id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt', md5Checksum: 'NEW' },
    ]);
    setExisting([
      {
        id: 'ff-old',
        driveFileId: 'd1',
        userId: 'user1',
        driveMd5Checksum: 'OLD',
        tags: [{ name: 'lake-tag' }],
        users: [],
        groups: [],
        isGlobalRead: false,
      },
    ]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());

    await run();

    expect(h.deleteFabFile).toHaveBeenCalledWith('user1', { id: 'ff-old' }, expect.anything());
  });

  it('retires pre-existing DUPLICATE copies of a still-present file, keeping the newest (P3)', async () => {
    // main's add-only handler had no walk de-dup, so a multi-parented file or an SQS retry could
    // leave a second non-pending row. It stays a lake member holding pre-edit content and no future
    // walk can see it, because the newest copy shadows it in the diff.
    h.walkFolder.mockResolvedValue([{ id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }]);
    setExisting([
      {
        id: 'ff-older',
        driveFileId: 'd1',
        userId: 'user1',
        createdAt: '2026-01-01T00:00:00.000Z',
        tags: [{ name: 'lake-tag' }],
      },
      {
        id: 'ff-newest',
        driveFileId: 'd1',
        userId: 'user1',
        createdAt: '2026-02-01T00:00:00.000Z',
        tags: [{ name: 'lake-tag' }],
      },
    ]);
    h.sessionsWithKnowledgeId.mockResolvedValue([{ id: 'nb1', knowledgeIds: ['ff-older'] }]);

    await run();

    // Only the duplicate goes; the newest copy stays live, so the file never loses its lake member.
    expect(h.deleteFabFile).toHaveBeenCalledTimes(1);
    expect(h.deleteFabFile).toHaveBeenCalledWith('user1', { id: 'ff-older' }, expect.anything());
    // The newest copy is what supersedes the duplicate, so it inherits the duplicate's notebook link
    // instead of the notebook silently losing the document.
    expect(h.sessionUpdate).toHaveBeenCalledWith({ id: 'nb1', knowledgeIds: ['ff-older', 'ff-newest'] });
    // Nothing was edited, so no re-ingest - and the "nothing to ingest" exit still settles what the
    // duplicate retire changed: the reclaimed bytes and the lake's stats.
    expect(h.batchCreate).not.toHaveBeenCalled();
    expect(h.incrementCurrentStorage).toHaveBeenCalledWith('org1', -100, 'session');
    expect(h.recomputeLakeStats).toHaveBeenCalledTimes(1);
  });

  it('does not double-retire duplicates whose driveFileId is gone from the folder', async () => {
    // Every copy of a vanished driveFileId is already in `removed` and handled there; the duplicate
    // sweep must skip it rather than unpick it a second time (removeFileFromLake throws NotFoundError
    // the second time, which would abort the reconcile mid-prune). `keep` anchors the walk so the
    // empty-walk guard does not fire and this actually exercises the prune.
    h.walkFolder.mockResolvedValue([{ id: 'keep', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }]);
    setExisting([
      {
        id: 'ff-keep',
        driveFileId: 'keep',
        userId: 'user1',
        createdAt: '2026-01-01T00:00:00.000Z',
        tags: [{ name: 'lake-tag' }],
      },
      {
        id: 'ff-a',
        driveFileId: 'gone',
        userId: 'user1',
        createdAt: '2026-01-01T00:00:00.000Z',
        tags: [{ name: 'lake-tag' }],
      },
      {
        id: 'ff-b',
        driveFileId: 'gone',
        userId: 'user1',
        createdAt: '2026-02-01T00:00:00.000Z',
        tags: [{ name: 'lake-tag' }],
      },
    ]);

    await run();

    // Both vanished copies unpicked exactly once each, by the genuine-delete pass only, and each
    // deleted as its owner - a file gone from the folder leaves with its source.
    expect(h.removeFileFromLake).toHaveBeenCalledTimes(2);
    expect(h.removeFileFromLake).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'ff-a', expect.anything(), {
      origin: 'connector',
    });
    expect(h.removeFileFromLake).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'ff-b', expect.anything(), {
      origin: 'connector',
    });
    expect(h.deleteFabFile).toHaveBeenCalledTimes(2);
    expect(h.deleteFabFile).toHaveBeenCalledWith('user1', { id: 'ff-a' }, expect.anything());
    expect(h.deleteFabFile).toHaveBeenCalledWith('user1', { id: 'ff-b' }, expect.anything());
  });

  it('does NOT retire the stale copy when the edited file fails to re-fetch (no eviction)', async () => {
    // B2: an edit that pushes a file past a deterministic fetch gate (oversized / unsupported /
    // export-too-large) must leave the working pre-edit copy in place, not evict it for good.
    h.walkFolder.mockResolvedValue([
      { id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt', md5Checksum: 'NEW' },
    ]);
    setExisting([{ id: 'ff-old', driveFileId: 'd1', driveMd5Checksum: 'OLD' }]);
    h.fetchDriveFileContent.mockResolvedValue({ ok: false as const, reason: 'unsupported' });

    await run();

    // Nothing uploaded, so the stale copy stays: no delete, no membership pull, no stats churn.
    expect(h.upload).not.toHaveBeenCalled();
    expect(h.deleteFabFile).not.toHaveBeenCalled();
    expect(h.removeFileFromLake).not.toHaveBeenCalled();
    expect(h.recomputeLakeStats).not.toHaveBeenCalled();
    expect(h.recordSkippedDriveFile).toHaveBeenCalledWith('batch1', 'd1');
  });

  it('refuses an over-cap folder BEFORE any removal, so an edit-heavy over-cap run evicts nothing', async () => {
    // B1: removals must not run on a run that then bails at the cap. Existing lake members + >cap
    // candidates (adds + one edit) must leave the lake untouched - no delete, no retire, no stats.
    const priorDocs = Array.from({ length: 3 }, (_, i) => ({
      id: `ff-e${i}`,
      driveFileId: `e${i}`,
      driveMd5Checksum: 'OLD',
    }));
    const edits = priorDocs.map((_, i) => ({
      id: `e${i}`,
      name: `e${i}.txt`,
      mimeType: 'text/plain',
      relativePath: `e${i}.txt`,
      md5Checksum: 'NEW',
    }));
    const adds = Array.from({ length: MAX_INGEST_CANDIDATES }, (_, i) => ({
      id: `a${i}`,
      name: `a${i}.txt`,
      mimeType: 'text/plain',
      relativePath: `a${i}.txt`,
    }));
    setExisting(priorDocs);
    h.walkFolder.mockResolvedValue([...edits, ...adds]); // cap + 3 candidates

    await run();

    expect(h.removeFileFromLake).not.toHaveBeenCalled();
    expect(h.deleteFabFile).not.toHaveBeenCalled();
    expect(h.recomputeLakeStats).not.toHaveBeenCalled();
    expect(h.batchCreate).not.toHaveBeenCalled();
    expect(h.createFabFile).not.toHaveBeenCalled();
    expect(h.releaseSyncClaim).toHaveBeenCalledWith(
      'conn1',
      'token-claim',
      expect.stringContaining('limit for one sync')
    );
  });

  it('removes a file from the lake when it is gone from the folder (no re-ingest)', async () => {
    // d1 still present (unchanged); d2 vanished from the folder -> unpick AND delete it as its owner.
    h.walkFolder.mockResolvedValue([{ id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }]);
    setExisting([
      { id: 'ff-d1', driveFileId: 'd1', userId: 'user1' },
      { id: 'ff-d2', driveFileId: 'd2', userId: 'user1', tags: [] },
    ]);

    await run();

    expect(h.removeFileFromLake).toHaveBeenCalledTimes(1);
    expect(h.removeFileFromLake).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'ff-d2',
      expect.anything(),
      { origin: 'connector' }
    );
    // A connector-minted file leaves with its source: the delete reaps chunks/index/links/S3/quota.
    expect(h.deleteFabFile).toHaveBeenCalledTimes(1);
    expect(h.deleteFabFile).toHaveBeenCalledWith('user1', { id: 'ff-d2' }, expect.anything());
    // Reclaimed bytes come off the removed row's own owner.
    expect(h.incrementCurrentStorage).toHaveBeenCalledWith('org1', -100, 'session');
    expect(h.recomputeLakeStats).toHaveBeenCalledTimes(1);
    expect(h.batchCreate).not.toHaveBeenCalled();
    expect(h.releaseSyncClaim).toHaveBeenCalledWith('conn1', 'token-claim', null);
  });

  it('only unpicks a removed file that is shared outside its owner', async () => {
    // The delete is global, so it would take the share vector with it; the sharee keeps reading the
    // copy rather than losing access. Same gate as an edit-retire.
    h.walkFolder.mockResolvedValue([{ id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }]);
    setExisting([
      { id: 'ff-d1', driveFileId: 'd1', userId: 'user1' },
      { id: 'ff-d2', driveFileId: 'd2', userId: 'user1', tags: [], users: [{ userId: 'bob', permissions: 'read' }] },
    ]);

    await run();

    expect(h.removeFileFromLake).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'ff-d2',
      expect.anything(),
      { origin: 'connector' }
    );
    expect(h.deleteFabFile).not.toHaveBeenCalled();
    expect(h.changeStorageSize).not.toHaveBeenCalled();
    expect(h.incrementCurrentStorage).not.toHaveBeenCalled();
  });

  it('only unpicks a removed file that another lake still holds', async () => {
    h.walkFolder.mockResolvedValue([{ id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }]);
    setExisting([
      { id: 'ff-d1', driveFileId: 'd1', userId: 'user1' },
      { id: 'ff-d2', driveFileId: 'd2', userId: 'user1', tags: [] },
    ]);
    h.findOtherLakeClaims.mockResolvedValue({ metaTagNames: ['datalake:handbuilt-b'], prefixArmLakes: [] });

    await run();

    expect(h.removeFileFromLake).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'ff-d2',
      expect.anything(),
      { origin: 'connector' }
    );
    expect(h.deleteFabFile).not.toHaveBeenCalled();
  });

  it('only unpicks a removed file whose owner no longer exists, and the run still completes', async () => {
    h.walkFolder.mockResolvedValue([{ id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }]);
    setExisting([
      { id: 'ff-d1', driveFileId: 'd1', userId: 'user1' },
      { id: 'ff-d2', driveFileId: 'd2', userId: 'deleted-user', tags: [] },
    ]);
    h.userRepoFindById.mockResolvedValue(null);

    await run();

    expect(h.removeFileFromLake).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'ff-d2',
      expect.anything(),
      { origin: 'connector' }
    );
    expect(h.deleteFabFile).not.toHaveBeenCalled();
    expect(h.releaseSyncClaim).toHaveBeenCalledWith('conn1', 'token-claim', null);
  });

  it('does not carry forward notebook links or tags when a removed file is deleted', async () => {
    // A removal has no replacement, so there is nothing to move the links/tags onto - they go with
    // the source. (An edit's retire carries them; see the edit tests.)
    h.walkFolder.mockResolvedValue([{ id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }]);
    setExisting([
      { id: 'ff-d1', driveFileId: 'd1', userId: 'user1' },
      { id: 'ff-d2', driveFileId: 'd2', userId: 'user1', tags: [{ name: 'q3-review', strength: 7 }] },
    ]);
    h.sessionsWithKnowledgeId.mockResolvedValue([{ id: 'nb1', knowledgeIds: ['ff-d2'] }]);

    await run();

    expect(h.deleteFabFile).toHaveBeenCalledWith('user1', { id: 'ff-d2' }, expect.anything());
    expect(h.sessionUpdate).not.toHaveBeenCalled();
    expect(h.pushTagsByFabFileId).not.toHaveBeenCalled();
  });

  it('refuses to prune the whole lake when the folder walk comes back empty (transient-glitch guard)', async () => {
    // An empty walk while the lake still holds files is treated as a Drive hiccup, not a real
    // empty-out: no removals, no batch, just a clean health update.
    h.walkFolder.mockResolvedValue([]);
    setExisting([
      { id: 'ff-d1', driveFileId: 'd1' },
      { id: 'ff-d2', driveFileId: 'd2' },
    ]);

    await run();

    expect(h.removeFileFromLake).not.toHaveBeenCalled();
    expect(h.batchCreate).not.toHaveBeenCalled();
    expect(h.releaseSyncClaim).toHaveBeenCalledWith('conn1', 'token-claim', null);
    // Same guard for the not-ingested list: an untrusted empty walk must not wipe it.
    expect(h.pruneMissingSkips).not.toHaveBeenCalled();
  });

  describe('not-ingested list', () => {
    it('records each skipped file on the lake by name, path and reason', async () => {
      h.walkFolder.mockResolvedValue([
        {
          id: 'big',
          name: 'huge.pdf',
          mimeType: 'application/pdf',
          relativePath: 'a/huge.pdf',
          size: 200 * 1024 * 1024,
        },
        { id: 'form', name: 'Survey', mimeType: 'application/vnd.google-apps.form', relativePath: 'a/Survey' },
        { id: 'full', name: 'b.txt', mimeType: 'text/plain', relativePath: 'b.txt' },
      ]);
      h.fetchDriveFileContent
        .mockResolvedValueOnce({ ok: false, reason: 'unsupported', detail: 'application/vnd.google-apps.form' })
        .mockResolvedValueOnce(okBytes());
      h.checkStorageLimit.mockRejectedValueOnce(storageRefusal());

      await run();

      expect(h.recordSkip).toHaveBeenCalledWith({
        dataLakeId: 'lake1',
        sourceKind: 'google_drive',
        sourceId: 'big',
        name: 'huge.pdf',
        relativePath: 'a/huge.pdf',
        relativePathIsPartial: false,
        mimeType: 'application/pdf',
        size: 200 * 1024 * 1024,
        reason: 'oversized',
      });
      expect(h.recordSkip).toHaveBeenCalledWith(
        expect.objectContaining({ sourceId: 'form', name: 'Survey', reason: 'unsupported' })
      );
      // The fetched byte count, not the (absent) listed size, is what the quota refused.
      expect(h.recordSkip).toHaveBeenCalledWith(
        expect.objectContaining({ sourceId: 'full', reason: 'storage_limit', size: 10 })
      );
    });

    it('records the skip on the lake list even when the chain already counted it', async () => {
      // recordSkippedDriveFile's false is a per-chain de-dup, not "not skipped".
      h.recordSkippedDriveFile.mockResolvedValue(false);
      h.walkFolder.mockResolvedValue([
        { id: 'big', name: 'huge.pdf', mimeType: 'application/pdf', relativePath: 'huge.pdf', size: 200 * 1024 * 1024 },
      ]);

      await run();

      expect(h.recordSkip).toHaveBeenCalledWith(expect.objectContaining({ sourceId: 'big', reason: 'oversized' }));
    });

    it('never records a rate-limited fetch, which is deferred rather than skipped', async () => {
      h.walkFolder.mockResolvedValue([{ id: 'file-1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }]);
      h.fetchDriveFileContent.mockResolvedValue({ ok: false, reason: 'rate_limited' });

      await run();

      expect(h.recordSkip).not.toHaveBeenCalled();
    });

    it("clears a file's row once it ingests", async () => {
      h.walkFolder.mockResolvedValue([{ id: 'file-1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }]);
      h.fetchDriveFileContent.mockResolvedValue(okBytes());

      await run();

      expect(h.upload).toHaveBeenCalledTimes(1);
      expect(h.clearSkipSources).toHaveBeenCalledWith('lake1', 'google_drive', ['file-1']);
    });

    it('never prunes on an empty walk, even with no ingested files to protect', async () => {
      // Every file in the folder was skipped, so the lake holds none of this connection's files.
      h.walkFolder.mockResolvedValue([]);
      setExisting([]);

      await run();

      expect(h.pruneMissingSkips).not.toHaveBeenCalled();
    });

    it('falls back to the Drive id for a file with an empty name', async () => {
      h.walkFolder.mockResolvedValue([
        { id: 'big', name: '', mimeType: 'application/pdf', relativePath: '', size: 200 * 1024 * 1024 },
      ]);

      await run();

      expect(h.recordSkip).toHaveBeenCalledWith(expect.objectContaining({ sourceId: 'big', name: 'big' }));
    });

    it('prunes rows for files a full walk no longer sees', async () => {
      h.walkFolder.mockResolvedValue([
        { id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' },
        { id: 'd2', name: 'b.txt', mimeType: 'text/plain', relativePath: 'b.txt' },
        { id: 'big', name: 'big.pdf', mimeType: 'application/pdf', relativePath: 'big.pdf', size: 200 * 1024 * 1024 },
      ]);
      h.fetchDriveFileContent.mockResolvedValue(okBytes());

      await run();

      expect(h.pruneMissingSkips).toHaveBeenCalledWith('lake1', 'google_drive', new Set(['d1', 'd2', 'big']));
    });
  });

  it('refuses a folder over the candidate cap before creating any batch or FabFile', async () => {
    // The cap now bounds the un-sliceable walk+diff, not one run's throughput. Past it, refuse up front
    // - no batch, no FabFile, a guiding error - so no partial state is ever written.
    const tooMany = Array.from({ length: MAX_INGEST_CANDIDATES + 1 }, (_, i) => ({
      id: `d${i}`,
      name: `f${i}.txt`,
      mimeType: 'text/plain',
      relativePath: `f${i}.txt`,
    }));
    h.walkFolder.mockResolvedValue(tooMany);

    await run();

    expect(h.batchCreate).not.toHaveBeenCalled();
    expect(h.createFabFile).not.toHaveBeenCalled();
    expect(h.releaseSyncClaim).toHaveBeenCalledWith(
      'conn1',
      'token-claim',
      expect.stringContaining('limit for one sync')
    );
  });

  describe('cross-run continuation for a folder larger than one run', () => {
    const walkOf = (...ids: string[]) =>
      ids.map(id => ({ id, name: `${id}.txt`, mimeType: 'text/plain', relativePath: `${id}.txt` }));

    it('yields to a continuation slice instead of running out of time mid-loop', async () => {
      // The failure this whole mechanism exists for: without the deadline guard the run is KILLED
      // part-way through, SQS redelivers, and the retry re-creates the un-uploaded tail as duplicates
      // (its rows are still `pending`, so the dedup cannot see them). Yield after one file instead.
      h.walkFolder.mockResolvedValue(walkOf('d1', 'd2', 'd3'));
      h.fetchDriveFileContent.mockResolvedValue(okBytes());

      await run({ connectionId: 'conn1' }, contextAllowingFiles(1));

      expect(h.upload).toHaveBeenCalledTimes(1);
      // The claim is HANDED to the next slice, never released: a poll slipping in between slices would
      // start a competing walk that duplicates the tail, which is the same failure by another route.
      expect(h.renewSyncClaim).toHaveBeenCalledWith('conn1', 'batch1', 'token-claim');
      expect(h.releaseSyncClaim).not.toHaveBeenCalled();
      // forceFullWalk: true even though the original payload never set it - this run took the full-walk
      // branch (no stored cursor yet) and the continuation must stay in that SAME mode, not re-derive it
      // from a syncCursor that (correctly) has not advanced mid-chain (#2396).
      expect(h.sendToQueue).toHaveBeenCalledWith('ingest-queue-url', {
        connectionId: 'conn1',
        resumeBatchId: 'batch1',
        slice: 1,
        claimToken: 'token-renew',
        forceFullWalk: true,
      });
      // The batch belongs to the chain until it ends, so this slice must not settle it.
      expect(h.finalizeBatchIfComplete).not.toHaveBeenCalled();
      expect(h.setTotalFilesIfActive).not.toHaveBeenCalled();
    });

    it('yields before the FIRST file too when the walk and diff already ate the budget', async () => {
      // A slice whose un-sliceable walk+diff consumed the invocation - the large-folder case slicing
      // exists for - must not start a file it cannot finish. Starting one anyway is a hard kill between
      // appendFiles and the end of storage.upload, with no release: a manifest entry that never
      // advances, and a connection stuck 'syncing' until a manual Re-sync.
      h.walkFolder.mockResolvedValue(walkOf('d1', 'd2'));
      h.fetchDriveFileContent.mockResolvedValue(okBytes());

      await run({ connectionId: 'conn1' }, contextWithNoBudget());

      expect(h.upload).not.toHaveBeenCalled();
      expect(h.createFabFile).not.toHaveBeenCalled();
      expect(h.sendToQueue).toHaveBeenCalledWith('ingest-queue-url', {
        connectionId: 'conn1',
        resumeBatchId: 'batch1',
        slice: 1,
        claimToken: 'token-renew',
        forceFullWalk: true,
      });
    });

    it('adopts the in-flight batch on the next run and ingests only the un-uploaded tail', async () => {
      // The resume path. d1 landed in the previous slice: it is still `pending` (so absent from the
      // stored set the diff reads) and would read as a brand-new ADD without the batch subtraction.
      h.walkFolder.mockResolvedValue(walkOf('d1', 'd2'));
      h.fetchDriveFileContent.mockResolvedValue(okBytes());
      h.batchFindById.mockResolvedValue({
        id: 'batch1',
        dataLakeId: 'lake1',
        status: 'processing',
        totalFiles: 2,
        skippedFiles: 0,
        // The prior slice's entry plus the one this slice appends - the state settleChainedBatch reads.
        files: [
          { fabFileId: 'ff-prev', fileName: 'd1.txt' },
          { fabFileId: 'ff2', fileName: 'd2.txt' },
        ],
        vectorizedFiles: 0,
        failedFiles: 0,
      });
      h.findDriveFileIdsByBatchId.mockResolvedValue(['d1']);

      await run({ connectionId: 'conn1', resumeBatchId: 'batch1', slice: 1, claimToken: 'tok0' });

      expect(h.adoptSyncClaim).toHaveBeenCalledWith('conn1', 'batch1', 'tok0');
      expect(h.claimForSync).not.toHaveBeenCalled();
      // One batch for the whole sync, and exactly one new FabFile - d1 is NOT re-ingested.
      expect(h.batchCreate).not.toHaveBeenCalled();
      expect(h.createFabFile).toHaveBeenCalledTimes(1);
      expect(h.createFabFile.mock.calls[0][0]).toMatchObject({ driveFileId: 'd2' });
      // Chain over: what it produced (1 carried entry + 1 new) already matches the plan, so no re-plan
      // is needed and the finalize gate is nudged - the batch cannot strand in `processing`.
      expect(h.setTotalFilesIfActive).not.toHaveBeenCalled();
      expect(h.finalizeBatchIfComplete).toHaveBeenCalled();
      // This slice ADOPTED the chain, so the token it releases with is the one adoptSyncClaim rotated
      // onto it - not the one a fresh claimForSync would have minted.
      expect(h.releaseSyncClaim).toHaveBeenCalledWith('conn1', 'token-adopt', null);
    });

    it('re-plans the shared batch down to what the chain actually produced', async () => {
      // The final slice ingests fewer files than the chain originally planned for (folder shrank, or
      // the plan was raised for files that then vanished). Left alone the gate is unreachable and the
      // batch sits in `processing` until the stuck-batch reconciler force-fails it.
      h.walkFolder.mockResolvedValue(walkOf('d1', 'd2'));
      h.fetchDriveFileContent.mockResolvedValue(okBytes());
      h.findDriveFileIdsByBatchId.mockResolvedValue(['d1']);
      h.batchFindById.mockResolvedValue({
        id: 'batch1',
        dataLakeId: 'lake1',
        status: 'processing',
        totalFiles: 9,
        skippedFiles: 0,
        files: [{ fabFileId: 'ff-prev' }, { fabFileId: 'ff-new' }],
        vectorizedFiles: 0,
        failedFiles: 0,
      });

      await run({ connectionId: 'conn1', resumeBatchId: 'batch1', slice: 1 });

      // Narrowed to what the chain produced, with the 7 planned-but-unfinished recorded alongside it.
      expect(h.setTotalFilesIfActive).toHaveBeenCalledWith('batch1', 2, 7);
    });

    it('starts a fresh batch when the batch it was told to resume has already been settled', async () => {
      // The stuck-batch reconciler can force a batch terminal while the continuation message waits.
      // Appending to it would strand manifest entries nothing will ever finalize.
      h.walkFolder.mockResolvedValue(walkOf('d1'));
      h.fetchDriveFileContent.mockResolvedValue(okBytes());
      h.batchFindById.mockResolvedValue({ id: 'batch1', dataLakeId: 'lake1', status: 'failed', totalFiles: 5 });

      await run({ connectionId: 'conn1', resumeBatchId: 'batch1', slice: 1 });

      expect(h.batchCreate).toHaveBeenCalledTimes(1);
      expect(h.findDriveFileIdsByBatchId).not.toHaveBeenCalled();
      expect(h.createFabFile).toHaveBeenCalledTimes(1);
    });

    it('stops the chain at the slice ceiling and leaves the remainder to the next poll', async () => {
      h.walkFolder.mockResolvedValue(walkOf('d1', 'd2', 'd3'));
      h.fetchDriveFileContent.mockResolvedValue(okBytes());
      h.findDriveFileIdsByBatchId.mockResolvedValue([]);
      h.batchFindById.mockResolvedValue({
        id: 'batch1',
        dataLakeId: 'lake1',
        status: 'processing',
        totalFiles: 3,
        skippedFiles: 0,
        files: [{ fabFileId: 'ff1' }],
        vectorizedFiles: 0,
        failedFiles: 0,
      });

      await run(
        { connectionId: 'conn1', resumeBatchId: 'batch1', slice: MAX_INGEST_SLICES - 1 },
        contextAllowingFiles(1)
      );

      expect(h.sendToQueue).not.toHaveBeenCalled();
      // Settled rather than stranded, the claim released, and the operator told why it stopped short.
      expect(h.setTotalFilesIfActive).toHaveBeenCalledWith('batch1', 1, 2);
      expect(h.releaseSyncClaim).toHaveBeenCalledWith(
        'conn1',
        'token-claim',
        expect.stringContaining('continuation runs')
      );
    });

    it('defers the rest of the slice on a Drive rate limit instead of silently short-changing the batch', async () => {
      // The bug this exists for: a 429 used to come back as reason 'error', which the loop recorded
      // as a PERMANENT skip. recordSkippedDriveFile is idempotent per chain, so the file was
      // subtracted from every later walk - gone from the lake for good - while `skippedFiles` carried
      // the batch over the finalize gate and the whole sync reported success.
      h.walkFolder.mockResolvedValue(walkOf('d1', 'd2', 'd3'));
      h.fetchDriveFileContent
        .mockResolvedValueOnce(okBytes())
        .mockResolvedValueOnce({ ok: false, reason: 'rate_limited', detail: 'Rate Limit Exceeded' });

      await run({ connectionId: 'conn1' });

      // The throttled file keeps its candidacy: no skip recorded, so the continuation's walk still
      // sees it. d3 is never even attempted - the quota is exhausted, not this one file.
      expect(h.recordSkippedDriveFile).not.toHaveBeenCalled();
      expect(h.fetchDriveFileContent).toHaveBeenCalledTimes(2);
      expect(h.upload).toHaveBeenCalledTimes(1);

      // And the batch is handed on rather than settled, so nothing can report this run complete.
      expect(h.finalizeBatchIfComplete).not.toHaveBeenCalled();
      expect(h.setTotalFilesIfActive).not.toHaveBeenCalled();
      expect(h.releaseSyncClaim).not.toHaveBeenCalled();
      expect(h.sendToQueue).toHaveBeenCalledWith(
        'ingest-queue-url',
        { connectionId: 'conn1', resumeBatchId: 'batch1', slice: 1, claimToken: 'token-renew', forceFullWalk: true },
        expect.any(Number)
      );
      // Unlike the deadline yield, a throttled slice delays its continuation - coming straight back
      // would hit the same exhausted quota.
      expect(h.sendToQueue.mock.calls[0][2]).toBeGreaterThanOrEqual(60);
    });

    it('defers the whole sync when Drive throttles the folder WALK, rather than letting it DLQ', async () => {
      // The walk is the one Drive call with no slice to hand off to, so a throttle there used to
      // throw for SQS to redeliver - flat, twice, DLQ. Each redelivery also re-walks the folder from
      // scratch, adding load to the very quota that is exhausted.
      h.walkFolder.mockRejectedValue(
        Object.assign(new Error('Rate Limit Exceeded'), { code: 429, response: { status: 429 } })
      );

      await expect(run({ connectionId: 'conn1' })).resolves.toBeUndefined();

      // Nothing was touched, the claim is handed back so the deferred run can take it, and the
      // deferral is delayed rather than immediate.
      expect(h.batchCreate).not.toHaveBeenCalled();
      expect(h.releaseSyncClaim).toHaveBeenCalledWith('conn1', 'token-claim', null);
      expect(h.sendToQueue).toHaveBeenCalledWith(
        'ingest-queue-url',
        { connectionId: 'conn1', redriveCount: 1 },
        expect.any(Number)
      );
      expect(h.sendToQueue.mock.calls[0][2]).toBeGreaterThanOrEqual(60);
    });

    it('defers the whole sync when the folder walk runs out of invocation time, not just on a throttle', async () => {
      // walkFolder throws this when its own remainingMs() check trips mid-tree - a large folder can
      // now spend the whole invocation just walking, and this must not be killed with the claim
      // stranded any more than an actual Drive throttle is.
      h.walkFolder.mockRejectedValue(new DriveWalkTimeBudgetExceededError());

      await expect(run({ connectionId: 'conn1' })).resolves.toBeUndefined();

      expect(h.batchCreate).not.toHaveBeenCalled();
      expect(h.releaseSyncClaim).toHaveBeenCalledWith('conn1', 'token-claim', null);
      expect(h.sendToQueue).toHaveBeenCalledWith(
        'ingest-queue-url',
        { connectionId: 'conn1', redriveCount: 1 },
        expect.any(Number)
      );
    });

    it('releases before it enqueues, so the deferred run finds a connection it can claim', async () => {
      // Enqueuing first would land a delayed message against a connection still marked 'syncing';
      // it would lose the claim, redrive again, and burn the bounded deferrals on the wrong problem.
      h.walkFolder.mockRejectedValue(Object.assign(new Error('429'), { code: 429 }));
      h.releaseSyncClaim.mockImplementation(async () => {
        h.order.push('release');
        return { id: 'conn1', status: 'connected' };
      });
      h.sendToQueue.mockImplementation(async () => void h.order.push('enqueue'));

      await run({ connectionId: 'conn1' });

      expect(h.order).toEqual(['release', 'enqueue']);
    });

    it('settles a continuation batch before deferring, so it cannot strand in processing', async () => {
      // A continuation throttled at its walk produced nothing, and the deferral comes back as a
      // FRESH chain - so its adopted batch has no later slice to close it out.
      h.walkFolder.mockRejectedValue(Object.assign(new Error('429'), { code: 429 }));
      h.batchFindById.mockResolvedValue({
        id: 'batch1',
        dataLakeId: 'lake1',
        status: 'processing',
        totalFiles: 2,
        skippedFiles: 0,
        files: [],
        vectorizedFiles: 0,
        failedFiles: 0,
      });

      await run({ connectionId: 'conn1', resumeBatchId: 'batch1', claimToken: 'token-prev', slice: 1 });

      expect(h.setTotalFilesIfActive).toHaveBeenCalled();
      expect(h.sendToQueue).toHaveBeenCalledWith(
        'ingest-queue-url',
        { connectionId: 'conn1', redriveCount: 1 },
        expect.any(Number)
      );
    });

    it('stops deferring a throttled walk once the redrives are spent, and says so', async () => {
      h.walkFolder.mockRejectedValue(Object.assign(new Error('429'), { code: 429 }));

      await run({ connectionId: 'conn1', redriveCount: MAX_INGEST_REDRIVES });

      expect(h.sendToQueue).not.toHaveBeenCalled();
      const [, , lastError] = h.releaseSyncClaim.mock.calls[0];
      expect(lastError).toContain('rate-limiting');
      expect(lastError).not.toContain('subfolders');
    });

    it('still throws a non-throttle walk failure through to SQS', async () => {
      // Only a throttle is sheddable. A broken folder id or a dead credential has to keep reaching
      // the DLQ, or a permanently-failing connection would defer quietly forever.
      h.walkFolder.mockRejectedValue(Object.assign(new Error('File not found'), { code: 404 }));

      await expect(run({ connectionId: 'conn1' })).rejects.toThrow('File not found');
      expect(h.sendToQueue).not.toHaveBeenCalled();
    });

    it('tells the operator the sync was rate-limited when a throttled chain hits the ceiling', async () => {
      // lastError is the only account of a chain that stopped short that reaches a user (the lake's
      // Drive chip surfaces it - describeDriveConnection), and the large-folder advice ("split into
      // subfolders") is both wrong and unactionable for a quota problem.
      h.walkFolder.mockResolvedValue(walkOf('d1', 'd2'));
      h.fetchDriveFileContent.mockResolvedValue({ ok: false, reason: 'rate_limited', detail: '429' });
      h.batchFindById.mockResolvedValue({
        id: 'batch1',
        dataLakeId: 'lake1',
        status: 'processing',
        totalFiles: 2,
        skippedFiles: 0,
        files: [],
        vectorizedFiles: 0,
        failedFiles: 0,
      });

      await run({ connectionId: 'conn1', resumeBatchId: 'batch1', slice: MAX_INGEST_SLICES - 1 });

      expect(h.sendToQueue).not.toHaveBeenCalled();
      expect(h.recordSkippedDriveFile).not.toHaveBeenCalled();
      const [, , lastError] = h.releaseSyncClaim.mock.calls[0];
      expect(lastError).toContain('rate-limiting');
      expect(lastError).not.toContain('subfolders');
    });

    it('records the write-off when a chain ends having ingested nothing at all', async () => {
      // The degenerate chain: throttled before the first file on the last slice, nothing produced.
      // Settling re-plans totalFiles DOWN to what the chain produced so the finalize gate is reachable
      // at all - which on its own turns "0 of 2 ingested" into an indistinguishable "0 of 0", i.e. a
      // clean success over an empty folder. The shortfall has to ride on that same update.
      h.walkFolder.mockResolvedValue(walkOf('d1', 'd2'));
      h.fetchDriveFileContent.mockResolvedValue({ ok: false, reason: 'rate_limited', detail: '429' });
      h.batchFindById.mockResolvedValue({
        id: 'batch1',
        dataLakeId: 'lake1',
        status: 'processing',
        totalFiles: 2,
        skippedFiles: 0,
        files: [],
        vectorizedFiles: 0,
        failedFiles: 0,
      });

      await run({ connectionId: 'conn1', resumeBatchId: 'batch1', slice: MAX_INGEST_SLICES - 1 });

      expect(h.setTotalFilesIfActive).toHaveBeenCalledWith('batch1', 0, 2);
      // Nothing was permanently skipped, which is what keeps the files re-walkable by the next poll.
      expect(h.recordSkippedDriveFile).not.toHaveBeenCalled();
    });

    it('tolerates a release that loses its CAS when the claim was taken away mid-slice', async () => {
      // Someone else owns the connection now (a stale-claim reclaim). The release still RUNS - it is a
      // compare-and-set on this run's token, so it misses the new owner's document and heals nothing,
      // which is what keeps a second walk from starting alongside theirs. What is pinned here is that
      // the handler tolerates the null: a lost release is an expected outcome, not a failure.
      h.walkFolder.mockResolvedValue(walkOf('d1', 'd2'));
      h.fetchDriveFileContent.mockResolvedValue(okBytes());
      h.renewSyncClaim.mockResolvedValue(null);
      h.releaseSyncClaim.mockResolvedValue(null);

      await run({ connectionId: 'conn1' }, contextAllowingFiles(1));

      expect(h.sendToQueue).not.toHaveBeenCalled();
      expect(h.releaseSyncClaim).toHaveBeenCalledWith('conn1', 'token-claim', null);
    });

    it('releases when a renew is rejected while this run STILL holds the claim', async () => {
      // A renew can be rejected without the claim having moved: a continuation whose adopt WON but
      // whose batch is no longer adoptable (settled meanwhile) plans a FRESH batch, so it renews a
      // batch id the connection's pointer does not match and misses both $or arms while its token is
      // still live. Returning without releasing would park a connection this run genuinely owns at
      // 'syncing' until the chained-stale window reclaims it an hour later - no poll can pick it up
      // in the meantime (findDueForPoll filters on 'connected') and disconnect 409s while syncing.
      h.adoptSyncClaim.mockResolvedValue('token-adopt');
      h.walkFolder.mockResolvedValue(walkOf('d1', 'd2'));
      h.fetchDriveFileContent.mockResolvedValue(okBytes());
      // Terminal, so adoptedBatch is null and the run plans a fresh batch under a live adopted claim.
      h.batchFindById.mockResolvedValue({
        id: 'batch1',
        dataLakeId: 'lake1',
        status: 'completed',
        totalFiles: 2,
        skippedFiles: 0,
        files: [],
        vectorizedFiles: 0,
        failedFiles: 0,
      });
      h.renewSyncClaim.mockResolvedValue(null);

      await run(
        { connectionId: 'conn1', resumeBatchId: 'batch1', slice: 1, claimToken: 'tok0' },
        contextAllowingFiles(1)
      );

      expect(h.sendToQueue).not.toHaveBeenCalled();
      expect(h.releaseSyncClaim).toHaveBeenCalledWith('conn1', 'token-adopt', null);
    });

    it('releases with the ROTATED token when the continuation enqueue fails after a successful renew', async () => {
      // The renew rotated the stored token, so the pre-rotation one this run arrived with is no longer
      // the claim. If the enqueue then throws, the catch must release on the ROTATED value or the CAS
      // misses its own connection: nothing is released, no continuation was enqueued, and the
      // connection sits at 'syncing' with every recovery route closed until the 60-minute chained-stale
      // window - a transient SQS blip turned into a wedge that needs a human.
      h.walkFolder.mockResolvedValue(walkOf('d1', 'd2'));
      h.fetchDriveFileContent.mockResolvedValue(okBytes());
      // Once, not a standing rejection: vi.clearAllMocks() clears calls but not implementations, so a
      // standing one would leak into every later test in this file.
      h.sendToQueue.mockRejectedValueOnce(new Error('sqs throttled'));

      await expect(run({ connectionId: 'conn1' }, contextAllowingFiles(1))).rejects.toThrow('sqs throttled');

      expect(h.renewSyncClaim).toHaveBeenCalledWith('conn1', expect.any(String), 'token-claim');
      expect(h.releaseSyncClaim).toHaveBeenCalledWith('conn1', 'token-renew', 'sqs throttled');
    });

    it('falls back to a fresh claim when a continuation finds its chain claim already gone', async () => {
      // The previous slice threw and released; SQS redelivered its message. The batch is still
      // adoptable, so the retry resumes the chain rather than re-creating the tail.
      h.adoptSyncClaim.mockResolvedValue(null);
      h.walkFolder.mockResolvedValue(walkOf('d1', 'd2'));
      h.fetchDriveFileContent.mockResolvedValue(okBytes());
      h.findDriveFileIdsByBatchId.mockResolvedValue(['d1']);
      h.batchFindById.mockResolvedValue({
        id: 'batch1',
        dataLakeId: 'lake1',
        status: 'processing',
        totalFiles: 2,
        skippedFiles: 0,
        files: [{ fabFileId: 'ff-prev' }, { fabFileId: 'ff-new' }],
        vectorizedFiles: 0,
        failedFiles: 0,
      });

      await run({ connectionId: 'conn1', resumeBatchId: 'batch1', slice: 1, claimToken: 'tok0' });

      expect(h.adoptSyncClaim).toHaveBeenCalledWith('conn1', 'batch1', 'tok0');
      expect(h.claimForSync).toHaveBeenCalledWith('conn1');
      expect(h.batchCreate).not.toHaveBeenCalled();
      expect(h.createFabFile).toHaveBeenCalledTimes(1);
      expect(h.createFabFile.mock.calls[0][0]).toMatchObject({ driveFileId: 'd2' });
    });

    it('renews against the token its FRESH claim minted, not the one its lost adopt presented', async () => {
      // A continuation whose adopt lost and that fell back to claimForSync now holds a DIFFERENT claim
      // than the payload names. renewSyncClaim compare-and-sets on the token the connection actually
      // stores, so presenting the payload's consumed one would fail every renew and collapse the chain
      // to a single slice - it has to carry the freshly-minted token forward instead.
      h.adoptSyncClaim.mockResolvedValue(null);
      h.walkFolder.mockResolvedValue(walkOf('d1', 'd2', 'd3'));
      h.fetchDriveFileContent.mockResolvedValue(okBytes());
      h.batchFindById.mockResolvedValue({
        id: 'batch1',
        dataLakeId: 'lake1',
        status: 'processing',
        totalFiles: 3,
        skippedFiles: 0,
        files: [],
        vectorizedFiles: 0,
        failedFiles: 0,
      });

      await run(
        { connectionId: 'conn1', resumeBatchId: 'batch1', slice: 1, claimToken: 'tok0' },
        contextAllowingFiles(1)
      );

      expect(h.renewSyncClaim).toHaveBeenCalledWith('conn1', 'batch1', 'token-claim');
      expect(h.sendToQueue).toHaveBeenCalledWith('ingest-queue-url', {
        connectionId: 'conn1',
        resumeBatchId: 'batch1',
        slice: 2,
        claimToken: 'token-renew',
        forceFullWalk: true,
      });
    });

    it('does not re-fetch a driveFileId the chain has already permanently skipped', async () => {
      // skip() mints no FabFile, so a permanently-unsupported file is invisible to
      // findDriveFileIdsByBatchId - without subtracting skippedDriveFileIds too, a chain would
      // re-fetch (and re-count) the same failing file on every slice.
      h.walkFolder.mockResolvedValue(walkOf('d1', 'd2'));
      h.fetchDriveFileContent.mockResolvedValue(okBytes());
      h.findDriveFileIdsByBatchId.mockResolvedValue([]);
      h.batchFindById.mockResolvedValue({
        id: 'batch1',
        dataLakeId: 'lake1',
        status: 'processing',
        totalFiles: 2,
        skippedFiles: 1,
        skippedDriveFileIds: ['d1'],
        files: [],
        vectorizedFiles: 0,
        failedFiles: 0,
      });

      await run({ connectionId: 'conn1', resumeBatchId: 'batch1', slice: 1, claimToken: 'tok0' });

      // The real assertion: without the skippedDriveFileIds subtraction, d1 would still read as a
      // fresh candidate and get fetched (and re-skipped) a second time. Exactly one fetch call, for d2
      // only, is what proves the subtraction is doing its job.
      expect(h.fetchDriveFileContent).toHaveBeenCalledTimes(1);
      expect(h.fetchDriveFileContent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: 'd2' }));
    });

    it('does not double-count a manifest entry that objectCreated also marked skipped', async () => {
      // objectCreated.ts marks an audio file's manifest entry 'skipped' (and increments skippedFiles)
      // AFTER this handler already appended it - so the entry has BOTH a manifest row and a counter
      // increment. Counting files.length as if disjoint from skippedFiles would double-count it and
      // leave the re-planned totalFiles one too high for the finalize gate to ever reach.
      h.walkFolder.mockResolvedValue(walkOf('d1'));
      h.findDriveFileIdsByBatchId.mockResolvedValue(['d1']);
      h.batchFindById.mockResolvedValue({
        id: 'batch1',
        dataLakeId: 'lake1',
        status: 'processing',
        totalFiles: 5,
        skippedFiles: 1,
        files: [
          { fabFileId: 'ff1', status: 'complete' },
          { fabFileId: 'ff2', status: 'skipped' },
        ],
        vectorizedFiles: 0,
        failedFiles: 0,
      });

      await run({ connectionId: 'conn1', resumeBatchId: 'batch1', slice: 1, claimToken: 'tok0' });

      // Correct: 1 non-skipped manifest entry + 1 skippedFiles = 2, not files.length(2) + skippedFiles(1) = 3.
      // The deferred count is derived from the SAME produced figure, so the double-count guard covers both.
      expect(h.setTotalFilesIfActive).toHaveBeenCalledWith('batch1', 2, 3);
    });

    it('settles an adopted batch when a later slice pushes the folder over the candidate cap', async () => {
      const tooMany = Array.from({ length: MAX_INGEST_CANDIDATES + 1 }, (_, i) => ({
        id: `d${i}`,
        name: `f${i}.txt`,
        mimeType: 'text/plain',
        relativePath: `f${i}.txt`,
      }));
      h.walkFolder.mockResolvedValue(tooMany);
      h.batchFindById.mockResolvedValue({
        id: 'batch1',
        dataLakeId: 'lake1',
        status: 'processing',
        totalFiles: 5,
        skippedFiles: 0,
        files: [{ fabFileId: 'ff-prev' }],
        vectorizedFiles: 0,
        failedFiles: 0,
      });

      await run({ connectionId: 'conn1', resumeBatchId: 'batch1', slice: 1, claimToken: 'tok0' });

      // Re-planned to what the chain actually produced (1 manifest entry) and nudged toward finalize,
      // instead of being left open with no owner once the cap refusal returns. The 4 candidates the
      // refusal wrote off are recorded rather than vanishing into the narrowed total.
      expect(h.setTotalFilesIfActive).toHaveBeenCalledWith('batch1', 1, 4);
      expect(h.finalizeBatchIfComplete).toHaveBeenCalled();
      expect(h.batchCreate).not.toHaveBeenCalled();
      expect(h.createFabFile).not.toHaveBeenCalled();
    });

    it('refuses a folder whose stored set is huge even though this slice only has a tiny delta', async () => {
      // Gating on the delta (candidates.length) would let a folder with a massive stable listing and a
      // five-file delta through every slice, paying the un-sliceable walk+diff cost the cap exists to
      // bound with the cap itself never tripping. Gate on walked.length / existingDocs.length instead.
      h.walkFolder.mockResolvedValue(walkOf('d1'));
      h.findByDriveConnectionIdInDataLake.mockResolvedValue(
        Array.from({ length: MAX_INGEST_CANDIDATES + 1 }, (_, i) => ({ id: `existing${i}`, driveFileId: `e${i}` }))
      );

      await run({ connectionId: 'conn1' });

      expect(h.createFabFile).not.toHaveBeenCalled();
      expect(h.releaseSyncClaim).toHaveBeenCalledWith('conn1', 'token-claim', expect.stringContaining('files'));
    });

    it.each([
      // The connection exit runs BEFORE the claim is taken, so it has nothing to release; the user exit
      // sits after it and must hand the claim back or the connection stays 'syncing' with no owner. The
      // lake exit deletes the connection outright instead (see the missing-lake tests below).
      ['the connection', () => h.connFindById.mockResolvedValue(null), false],
      ['the target data lake', () => h.lakeFindById.mockResolvedValue(null), false],
      ['the connecting user', () => h.userFindById.mockResolvedValue(null), true],
    ])('settles an adopted batch even when %s cannot be resolved', async (_label, breakLookup, releases) => {
      // These exits sit ABOVE where adoptedBatch is normally resolved, so a continuation reaching one
      // of them (a connection deleted mid-chain, a purged lake, a deleted connecting user) must still
      // settle the batch it was adopting via resumeBatchId directly - otherwise it strands in
      // `processing` with no owner until the stuck-batch reconciler force-fails it.
      breakLookup();
      h.batchFindById.mockResolvedValue({
        id: 'batch1',
        dataLakeId: 'lake1',
        status: 'processing',
        totalFiles: 3,
        skippedFiles: 0,
        files: [{ fabFileId: 'ff-prev' }],
        vectorizedFiles: 0,
        failedFiles: 0,
      });

      await run({ connectionId: 'conn1', resumeBatchId: 'batch1', slice: 1, claimToken: 'tok0' });

      expect(h.finalizeBatchIfComplete).toHaveBeenCalled();
      // Asserted explicitly because settleChainedBatch runs FIRST on both exits: without this, deleting
      // either release leaves the suite green.
      if (releases) expect(h.releaseSyncClaim).toHaveBeenCalledWith('conn1', 'token-adopt', null);
      else expect(h.releaseSyncClaim).not.toHaveBeenCalled();
    });

    it('stops syncing when the connecting user can no longer manage the lake', async () => {
      h.canStillManage.mockResolvedValue(false);

      await run({ connectionId: 'conn1' });

      expect(h.canStillManage).toHaveBeenCalledWith(expect.objectContaining({ id: 'user1' }), expect.anything());
      expect(h.releaseSyncClaim).toHaveBeenCalledWith('conn1', 'token-claim', expect.stringContaining('Reconnect'));
      expect(h.createFabFile).not.toHaveBeenCalled();
    });

    it('settles an adopted batch when the target lake is archived mid-chain', async () => {
      // Same early-return shape as the connection/lake/user-not-found exits above: a continuation
      // reaching a now-archived lake still owns an adopted batch that needs settling.
      h.lakeFindById.mockResolvedValue({
        id: 'lake1',
        status: 'archived',
        datalakeTag: 'lake-tag',
        fileTagPrefix: 'demo:',
        createdByUserId: 'creator1',
        organizationId: 'org1',
      });
      h.batchFindById.mockResolvedValue({
        id: 'batch1',
        dataLakeId: 'lake1',
        status: 'processing',
        totalFiles: 3,
        skippedFiles: 0,
        files: [{ fabFileId: 'ff-prev' }],
        vectorizedFiles: 0,
        failedFiles: 0,
      });

      await run({ connectionId: 'conn1', resumeBatchId: 'batch1', slice: 1, claimToken: 'tok0' });

      expect(h.finalizeBatchIfComplete).toHaveBeenCalled();
      expect(h.releaseSyncClaim).toHaveBeenCalledWith('conn1', 'token-adopt', null);
      expect(h.walkFolder).not.toHaveBeenCalled();
    });

    it('forwards the chain identity when a continuation loses the claim race and must defer', async () => {
      // A continuation that cannot re-adopt or freshly claim must not come back as a brand-new
      // first-slice sync on its deferred retry - that would carry no resumeBatchId, subtract
      // nothing, and re-ingest the still-`pending` tail as duplicate ADDs.
      h.adoptSyncClaim.mockResolvedValue(null);
      h.claimForSync.mockResolvedValue(null);
      h.connFindById.mockResolvedValue({
        id: 'conn1',
        status: 'syncing',
        targetDataLakeId: 'lake1',
        connectedBy: 'user1',
        organizationId: 'org1',
        driveFolderId: 'FOLDER',
      });

      await run({ connectionId: 'conn1', resumeBatchId: 'batch1', slice: 2, claimToken: 'tok0' });

      expect(h.sendToQueue).toHaveBeenCalledWith(
        'ingest-queue-url',
        {
          connectionId: 'conn1',
          redriveCount: 1,
          resumeBatchId: 'batch1',
          slice: 2,
          claimToken: 'tok0',
        },
        expect.any(Number)
      );
      expect(h.walkFolder).not.toHaveBeenCalled();
    });

    it('forwards forceFullWalk through a claim-race defer too, not just resumeBatchId (#2396)', async () => {
      // Same failure mode as the resumeBatchId one above: a manual "Re-sync everything" that loses this
      // race must not come back on its deferred retry as a plain run that could take the incremental
      // branch - that would silently drop the explicit full-walk the user asked for.
      h.claimForSync.mockResolvedValue(null);
      h.connFindById.mockResolvedValue({
        id: 'conn1',
        status: 'syncing',
        targetDataLakeId: 'lake1',
        connectedBy: 'user1',
        organizationId: 'org1',
        driveFolderId: 'FOLDER',
      });

      await run({ connectionId: 'conn1', forceFullWalk: true });

      expect(h.sendToQueue).toHaveBeenCalledWith(
        'ingest-queue-url',
        { connectionId: 'conn1', redriveCount: 1, forceFullWalk: true },
        expect.any(Number)
      );
    });
  });

  // Derived, not hand-listed, so a tenth DataLakeStatus cannot land here uncovered.
  it.each(DATA_LAKE_STATUSES.filter(s => s !== 'draft' && s !== 'active'))(
    'is a no-op, not a failure, when the target data lake is %s',
    async status => {
      h.lakeFindById.mockResolvedValue({
        id: 'lake1',
        status,
        datalakeTag: 'lake-tag',
        fileTagPrefix: 'demo:',
        createdByUserId: 'creator1',
      });

      await run();

      expect(h.walkFolder).not.toHaveBeenCalled();
      expect(h.batchCreate).not.toHaveBeenCalled();
      // Healed, not failed: the claim is released with no error, same as a fresh sync that found
      // nothing to do, so a lifecycle transition can never leave the connection stuck 'syncing'.
      expect(h.releaseSyncClaim).toHaveBeenCalledWith('conn1', 'token-claim', null);
      expect(h.sendToQueue).not.toHaveBeenCalled();
      // Heals forward, so a connection whose lake was archived before the write-time disable
      // shipped (or whose best-effort disable was lost) stops being enqueued after one poll.
      expect(h.disableDriveConnectionForLake).toHaveBeenCalledWith('lake1');
      // A soft-deleted lake can still be restored, so its connection must survive.
      expect(h.releaseDriveConnection).not.toHaveBeenCalled();
    }
  );

  it('retires the connection and frees its folder claim when the target data lake is gone', async () => {
    h.lakeFindById.mockResolvedValue(null);

    await run();

    expect(h.releaseDriveConnection).toHaveBeenCalledWith('conn1', { kind: 'organization', organizationId: 'org1' });
    // Releasing the claim would set the row back to 'connected', and the 6h poll would enqueue it forever.
    expect(h.releaseSyncClaim).not.toHaveBeenCalled();
    expect(h.walkFolder).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('hands the claim back for the next poll to retry when retiring a lakeless connection throws', async () => {
    h.lakeFindById.mockResolvedValue(null);
    h.releaseDriveConnection.mockRejectedValueOnce(new Error('mongo down'));

    await expect(run()).resolves.toBeUndefined();

    expect(h.releaseSyncClaim).toHaveBeenCalledWith('conn1', 'token-claim', null);
    expect(h.walkFolder).not.toHaveBeenCalled();
  });

  it('retires a personal connection under its connecting user when the target data lake is gone', async () => {
    h.connFindById.mockResolvedValue({ id: 'conn1', targetDataLakeId: 'lake1', connectedBy: 'u1', driveFolderId: 'F' });
    h.lakeFindById.mockResolvedValue(null);

    await run();

    expect(h.releaseDriveConnection).toHaveBeenCalledWith('conn1', { kind: 'user', userId: 'u1' });
  });

  it('hands the claim back when retiring a lakeless connection matches no row', async () => {
    h.lakeFindById.mockResolvedValue(null);
    h.releaseDriveConnection.mockResolvedValueOnce(false);

    await run();

    expect(h.releaseSyncClaim).toHaveBeenCalledWith('conn1', 'token-claim', null);
  });

  it('does not fail the drop when healing the enabled flag throws', async () => {
    h.lakeFindById.mockResolvedValue({
      id: 'lake1',
      status: 'archived',
      datalakeTag: 'lake-tag',
      fileTagPrefix: 'demo:',
      createdByUserId: 'creator1',
    });
    h.disableDriveConnectionForLake.mockRejectedValueOnce(new Error('mongo down'));

    await expect(run()).resolves.toBeUndefined();

    // The claim still has to come back, or a transient failure strands the connection 'syncing'.
    expect(h.releaseSyncClaim).toHaveBeenCalledWith('conn1', 'token-claim', null);
    expect(h.walkFolder).not.toHaveBeenCalled();
  });

  it('drops the run when the connection owner no longer matches the target lake owner', async () => {
    // The connect door only binds a connection to a lake of the same owner; re-checked here because
    // a lake's org/creator (or a mismatched row) can drift after the connection was made. The default
    // connection is org-owned (org1); make the lake personal (no organizationId) so the owners differ.
    h.lakeFindById.mockResolvedValue({
      id: 'lake1',
      status: 'active',
      datalakeTag: 'lake-tag',
      fileTagPrefix: 'demo:',
      createdByUserId: 'someone-else',
    });

    await run();

    expect(h.walkFolder).not.toHaveBeenCalled();
    expect(h.createFabFile).not.toHaveBeenCalled();
    expect(h.batchCreate).not.toHaveBeenCalled();
    expect(h.releaseSyncClaim).toHaveBeenCalledWith(
      'conn1',
      'token-claim',
      expect.stringContaining('no longer matches its data lake owner')
    );
  });

  describe('role-held admin permissions', () => {
    const ROLE_ID = 'a'.repeat(24);
    const DELETED_ROLE_ID = 'c'.repeat(24);
    const connectingUserWith = (adminRoleIds: unknown[]) =>
      h.userFindById.mockResolvedValue({ id: 'user1', adminRoleIds, save: h.userSave });
    const userHandedToAbility = () => h.defineAbilitiesFor.mock.calls[0][0] as Parameters<typeof hasAdminPermission>[0];

    beforeEach(() => {
      h.findAdminRoles.mockResolvedValue([{ permissions: ['settings:manage'] }]);
    });

    it('counts a permission held only through a role on the user the ability is built from', async () => {
      connectingUserWith([ROLE_ID]);

      await run();

      expect(h.findAdminRoles).toHaveBeenCalledWith([ROLE_ID]);
      expect(hasAdminPermission(userHandedToAbility(), 'settings:manage')).toBe(true);
    });

    it('refuses the permission on the next run once the role is removed', async () => {
      connectingUserWith([ROLE_ID]);
      await run();
      expect(hasAdminPermission(userHandedToAbility(), 'settings:manage')).toBe(true);

      h.defineAbilitiesFor.mockClear();
      connectingUserWith([]);
      await run();

      expect(hasAdminPermission(userHandedToAbility(), 'settings:manage')).toBe(false);
    });

    it('grants nothing for a deleted or malformed role id', async () => {
      h.findAdminRoles.mockResolvedValue([]);
      connectingUserWith([DELETED_ROLE_ID, 'not-an-id']);

      await run();

      expect(h.findAdminRoles).toHaveBeenCalledWith([DELETED_ROLE_ID]);
      expect(hasAdminPermission(userHandedToAbility(), 'settings:manage')).toBe(false);
    });

    it('builds no ability when the role lookup fails', async () => {
      connectingUserWith([ROLE_ID]);
      h.findAdminRoles.mockRejectedValue(new Error('db down'));

      await run().catch(() => undefined);

      expect(h.defineAbilitiesFor).not.toHaveBeenCalled();
    });
  });

  describe('personal connection owner', () => {
    const personalConnection = (connectedBy: string) => ({
      id: 'conn1',
      targetDataLakeId: 'lake1',
      connectedBy,
      driveFolderId: 'FOLDER',
    });
    const personalLake = (createdByUserId: string) => ({
      id: 'lake1',
      status: 'active',
      datalakeTag: 'lake-tag',
      fileTagPrefix: 'demo:',
      createdByUserId,
    });

    it("ingests a personal connection into its creator's own lake, resolving the token as that user", async () => {
      // The positive control for the owner gate: a check that regressed to comparing only `kind`
      // would still pass the mismatch cases, so this also pins the owner handed to the credential read.
      h.connFindById.mockResolvedValue(personalConnection('creator1'));
      h.lakeFindById.mockResolvedValue(personalLake('creator1'));
      h.walkFolder.mockResolvedValue([{ id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }]);
      h.fetchDriveFileContent.mockResolvedValue(okBytes());

      await run();

      expect(h.getValidConnectionDriveAccessToken).toHaveBeenCalledWith('conn1', { kind: 'user', userId: 'creator1' });
      expect(h.createFabFile).toHaveBeenCalledWith(expect.objectContaining({ driveFileId: 'd1' }), expect.anything());
    });

    it("gates a personal lake's files on the connecting user's quota, never an org's", async () => {
      h.connFindById.mockResolvedValue(personalConnection('creator1'));
      h.lakeFindById.mockResolvedValue(personalLake('creator1'));
      h.walkFolder.mockResolvedValue([{ id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }]);
      h.fetchDriveFileContent.mockResolvedValue(okBytes());

      await run();

      expect(h.checkStorageLimit).toHaveBeenCalledWith(
        { user: expect.objectContaining({ id: 'creator1' }), organizationId: undefined },
        10,
        expect.any(Function)
      );
      expect(h.orgFindById).not.toHaveBeenCalled();
    });

    it("drops user A's personal connection bound to user B's personal lake", async () => {
      h.connFindById.mockResolvedValue(personalConnection('alice'));
      h.lakeFindById.mockResolvedValue(personalLake('bob'));

      await run();

      expect(h.walkFolder).not.toHaveBeenCalled();
      expect(h.createFabFile).not.toHaveBeenCalled();
      expect(h.releaseSyncClaim).toHaveBeenCalledWith(
        'conn1',
        'token-claim',
        expect.stringContaining('no longer matches its data lake owner')
      );
    });
  });

  it('ingests a draft lake (the first sync of a freshly connected folder)', async () => {
    // The 'draft' arm of the guard is load-bearing and self-reinforcing: lakes are seeded 'draft'
    // (createDataLake), the connect door never moves the status, and the draft -> active flip only
    // happens once ingested files land and a recompute runs (recomputeLakeStats -> activateIfDraft).
    // Drop the arm and a newly connected folder never ingests, ever - the first sync drops, nothing
    // activates the lake, and every later poll drops for the same reason.
    h.lakeFindById.mockResolvedValue({
      id: 'lake1',
      status: 'draft',
      datalakeTag: 'lake-tag',
      fileTagPrefix: 'demo:',
      createdByUserId: 'creator1',
      organizationId: 'org1',
    });
    h.walkFolder.mockResolvedValue([{ id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());

    await run();

    expect(h.walkFolder).toHaveBeenCalled();
    expect(h.createFabFile).toHaveBeenCalledWith(expect.objectContaining({ driveFileId: 'd1' }), expect.anything());
    expect(h.batchCreate).toHaveBeenCalledWith(expect.objectContaining({ totalFiles: 1 }));
    // The heal belongs to the non-writable arm only - disabling a draft lake's connection here
    // would switch the poll off for the very lake that is mid-first-sync.
    expect(h.disableDriveConnectionForLake).not.toHaveBeenCalled();
  });

  it('releases the syncing claim (guarded) when the run throws mid-ingest', async () => {
    h.walkFolder.mockResolvedValue([{ id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());
    h.upload.mockRejectedValueOnce(new Error('s3 blip'));

    await expect(run()).rejects.toThrow('s3 blip');
    // The release heals status back to 'connected' and stamps lastPolledAt, so the failure has to ride
    // along as lastError or a deterministically-broken connection reads healthy and freshly-polled.
    expect(h.releaseSyncClaim).toHaveBeenCalledWith('conn1', 'token-claim', 's3 blip');
  });

  it('de-dups a multi-parented file so it is ingested once, not twice', async () => {
    // A legacy multi-parented Drive file surfaces once per parent in the walk; without de-dup it
    // would create two FabFiles for one add (and, when edited, double-remove -> NotFoundError throw).
    h.walkFolder.mockResolvedValue([
      { id: 'dup', name: 'a.txt', mimeType: 'text/plain', relativePath: 'p1/a.txt' },
      { id: 'dup', name: 'a.txt', mimeType: 'text/plain', relativePath: 'p2/a.txt' },
    ]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());

    await run();

    expect(h.batchCreate).toHaveBeenCalledWith(expect.objectContaining({ totalFiles: 1 }));
    expect(h.createFabFile).toHaveBeenCalledTimes(1);
  });

  it('retires an already-processed edit even when a LATER file throws mid-loop', async () => {
    // Per-file retirement (not batched at the end): the first edited file uploads and its stale copy
    // is retired BEFORE the second is processed, so a later throw does not strand ff-old1 as a
    // duplicate lake member. Both are edits, since candidates order adds before edits.
    h.walkFolder.mockResolvedValue([
      { id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt', md5Checksum: 'NEW' },
      { id: 'd2', name: 'b.txt', mimeType: 'text/plain', relativePath: 'b.txt', md5Checksum: 'NEW' },
    ]);
    setExisting([
      { id: 'ff-old1', driveFileId: 'd1', userId: 'user1', driveMd5Checksum: 'OLD', tags: [{ name: 'lake-tag' }] },
      { id: 'ff-old2', driveFileId: 'd2', userId: 'user1', driveMd5Checksum: 'OLD', tags: [{ name: 'lake-tag' }] },
    ]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());
    // d1 uploads fine (and is retired); d2's upload throws before its own retire.
    h.upload
      .mockImplementationOnce(async () => void h.order.push('upload'))
      .mockRejectedValueOnce(new Error('s3 blip'));

    await expect(run()).rejects.toThrow('s3 blip');

    // d1's stale copy was already retired; d2's was not (it threw first) - no orphaned duplicate for d1.
    expect(h.deleteFabFile).toHaveBeenCalledWith('user1', { id: 'ff-old1' }, expect.anything());
    expect(h.deleteFabFile).not.toHaveBeenCalledWith('user1', { id: 'ff-old2' }, expect.anything());
    expect(h.releaseSyncClaim).toHaveBeenCalledWith('conn1', 'token-claim', 's3 blip');
    // The `finally` still deducts what d1's committed delete gave back: the SQS retry re-walks and
    // never sees that copy again, so an un-flushed deduction would bill those bytes forever.
    expect(h.incrementCurrentStorage).toHaveBeenCalledWith('org1', -100, 'session');
    // ...and still recomputes: the retry sees a folder whose retires are already applied, finds
    // nothing to do, and would skip the recompute too, leaving fileCount overstated indefinitely.
    expect(h.recomputeLakeStats).toHaveBeenCalledTimes(1);
  });

  it("refunds an org lake's reclaimed bytes to the org counter atomically, never through a user document", async () => {
    // The org counter moves by $inc, so unlike a user's absolute save() it cannot clobber the run's
    // own upload increments, and the refund needs no user load beyond the up-front ability check.
    h.walkFolder.mockResolvedValue([
      { id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt', md5Checksum: 'NEW' },
    ]);
    setExisting([
      {
        id: 'ff-old',
        driveFileId: 'd1',
        userId: 'user1',
        organizationId: 'org1',
        driveMd5Checksum: 'OLD',
        tags: [{ name: 'lake-tag' }],
      },
    ]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());

    await run();

    expect(h.timeline).toEqual(['user-load:user1', 'upload', 'push-tags', 'delete:ff-old']);
    expect(h.incrementCurrentStorage).toHaveBeenCalledWith('org1', -100, 'session');
    expect(h.changeStorageSize).not.toHaveBeenCalled();
  });

  it('deducts a personal lake reclaim from a user re-read AFTER the uploads, not the one loaded up front (B2)', async () => {
    // changeStorageSize mutates in memory and save() writes an ABSOLUTE currentStorageSize. Every
    // storage.upload in the loop fires objectCreated, which loads and saves its OWN copy of the same
    // user, so deducting against the document read at the top of the handler would overwrite the whole
    // run's upload increments with a value computed before any of them happened.
    deletedRowStamp = {};
    h.connFindById.mockResolvedValue({
      id: 'conn1',
      targetDataLakeId: 'lake1',
      connectedBy: 'user1',
      driveFolderId: 'FOLDER',
    });
    h.lakeFindById.mockResolvedValue({
      id: 'lake1',
      status: 'active',
      datalakeTag: 'lake-tag',
      fileTagPrefix: 'demo:',
      createdByUserId: 'user1',
    });
    h.walkFolder.mockResolvedValue([
      { id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt', md5Checksum: 'NEW' },
    ]);
    setExisting([
      { id: 'ff-old', driveFileId: 'd1', userId: 'user1', driveMd5Checksum: 'OLD', tags: [{ name: 'lake-tag' }] },
    ]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());

    await run();

    // Two distinct loads: the ability check up front, then the deduction - and the deduction's comes
    // after the upload it must not clobber.
    expect(h.timeline).toEqual(['user-load:user1', 'upload', 'push-tags', 'delete:ff-old', 'user-load:user1']);
    // ...and it is genuinely the LATER document that gets mutated, not the one from the first load.
    const deducted = h.changeStorageSize.mock.calls[0][0];
    expect(deducted.loadedAt).toBe(5);
    expect(h.incrementCurrentStorage).not.toHaveBeenCalled();
  });

  it('refunds the retired row OWN owner, not whoever reconnected (B3)', async () => {
    // A reconnect re-stamps connectedBy (drive-sync.ts), after which that user owns none of the rows
    // already ingested. Running the delete as them would either deny - leaving an orphan FabFile plus
    // its chunks and S3 object per edit, with pre-edit content still retrievable - or take
    // deleteFabFile's self-unshare branch, which MUTATES the file's share list and notebook links
    // instead of reaping it.
    h.connFindById.mockResolvedValue({
      id: 'conn1',
      targetDataLakeId: 'lake1',
      connectedBy: 'bob', // reconnected by an org admin, long after alice ingested the folder
      organizationId: 'org1',
      driveFolderId: 'FOLDER',
    });
    h.walkFolder.mockResolvedValue([
      { id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt', md5Checksum: 'NEW' },
    ]);
    setExisting([
      { id: 'ff-old', driveFileId: 'd1', userId: 'alice', driveMd5Checksum: 'OLD', tags: [{ name: 'lake-tag' }] },
    ]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());

    await run();

    expect(h.deleteFabFile).toHaveBeenCalledWith('alice', { id: 'ff-old' }, expect.anything());
    // The bytes go back to the pool they were counted against (the lake's org), not to the reconnector
    // or the uploader.
    expect(h.incrementCurrentStorage).toHaveBeenCalledWith('org1', -100, 'session');
    expect(h.changeStorageSize).not.toHaveBeenCalled();
  });

  it("refunds a personal-owned retired row to its uploader even when the lake is the reconnector's", async () => {
    deletedRowStamp = {};
    h.connFindById.mockResolvedValue({
      id: 'conn1',
      targetDataLakeId: 'lake1',
      connectedBy: 'bob',
      organizationId: 'org1',
      driveFolderId: 'FOLDER',
    });
    h.walkFolder.mockResolvedValue([
      { id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt', md5Checksum: 'NEW' },
    ]);
    setExisting([
      { id: 'ff-old', driveFileId: 'd1', userId: 'alice', driveMd5Checksum: 'OLD', tags: [{ name: 'lake-tag' }] },
    ]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());

    await run();

    expect(h.changeStorageSize).toHaveBeenCalledWith(expect.objectContaining({ id: 'alice' }), -100);
    expect(h.changeStorageSize).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'bob' }), expect.anything());
    expect(h.incrementCurrentStorage).not.toHaveBeenCalled();
  });

  it('leaves a copy unpicked rather than failing the run when its owner no longer exists', async () => {
    // deleteFabFile throws UnauthorizedError on a missing actor. Left unguarded that is a deterministic
    // failure: every SQS retry re-walks, re-throws, and the message dies in the DLQ without converging.
    h.walkFolder.mockResolvedValue([
      { id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt', md5Checksum: 'NEW' },
    ]);
    setExisting([
      {
        id: 'ff-old',
        driveFileId: 'd1',
        userId: 'deleted-user',
        driveMd5Checksum: 'OLD',
        tags: [{ name: 'lake-tag' }],
      },
    ]);
    h.userRepoFindById.mockResolvedValue(null);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());

    await run();

    expect(h.deleteFabFile).not.toHaveBeenCalled();
    // Still unpicked from this lake, and the replacement still ingested - the run completes.
    expect(h.removeFileFromLake).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'ff-old',
      expect.anything(),
      { origin: 'connector' }
    );
    expect(h.upload).toHaveBeenCalledTimes(1);
  });

  it('carries the retired copy notebook links and hand-applied tags onto the replacement (B4)', async () => {
    // deleteFabFile strips the retired id from every session's knowledgeIds, and the replacement is
    // minted with this lake's tags only. Without a carry-over, a one-character edit in Drive silently
    // detaches the doc from every notebook holding it and drops every tag a human put on it.
    h.walkFolder.mockResolvedValue([
      { id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt', md5Checksum: 'NEW' },
    ]);
    setExisting([
      {
        id: 'ff-old',
        driveFileId: 'd1',
        userId: 'user1',
        driveMd5Checksum: 'OLD',
        tags: [
          { name: 'q3-review', strength: 7 },
          { name: 'legal', strength: 7 },
          { name: 'urgent', strength: 3 },
          // Membership, not content: minted by a lake door, so it must NOT ride along.
          { name: 'datalake:stale-leftover' },
        ],
      },
    ]);
    h.sessionsWithKnowledgeId.mockResolvedValue([
      { id: 'nb1', knowledgeIds: ['ff-old', 'other-file'] },
      { id: 'nb2', knowledgeIds: ['ff-old'] },
    ]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());

    await run();

    // Every notebook that held the doc now points at the fresh copy. The retired id is still listed
    // here because deleteFabFile is what removes it, in the very next write.
    expect(h.sessionUpdate).toHaveBeenCalledWith({ id: 'nb1', knowledgeIds: ['ff-old', 'other-file', 'ff1'] });
    expect(h.sessionUpdate).toHaveBeenCalledWith({ id: 'nb2', knowledgeIds: ['ff-old', 'ff1'] });
    // Tags keep the strength a human gave them, so they are pushed grouped by it rather than flattened.
    expect(h.pushTagsByFabFileId).toHaveBeenCalledWith('ff1', ['q3-review', 'legal'], 7);
    expect(h.pushTagsByFabFileId).toHaveBeenCalledWith('ff1', ['urgent'], 3);
    expect(h.pushTagsByFabFileId).not.toHaveBeenCalledWith(
      'ff1',
      expect.arrayContaining(['datalake:stale-leftover']),
      expect.anything()
    );
    // The carry-over lands BEFORE the delete that would otherwise destroy it.
    expect(h.timeline.indexOf('session-link')).toBeLessThan(h.timeline.indexOf('delete:ff-old'));
    expect(h.timeline.indexOf('push-tags')).toBeLessThan(h.timeline.indexOf('delete:ff-old'));
  });

  it('does not carry a tag that would enrol the REPLACEMENT in a lake of its own', async () => {
    // After a reconnect the replacement's owner differs from the retired copy's, so a tag that
    // conferred no membership under the old owner can match a prefix arm of a lake the NEW owner
    // created. Carrying it would silently add the fresh copy to that lake, behind the membership doors
    // a real join has to go through.
    h.connFindById.mockResolvedValue({
      id: 'conn1',
      targetDataLakeId: 'lake1',
      connectedBy: 'bob',
      organizationId: 'org1',
      driveFolderId: 'FOLDER',
    });
    h.loadPrefixArmCandidateLakes.mockResolvedValue([
      { id: 'bobs-lake', createdByUserId: 'bob', fileTagPrefix: 'acme:' },
    ]);
    h.walkFolder.mockResolvedValue([
      { id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt', md5Checksum: 'NEW' },
    ]);
    setExisting([
      {
        id: 'ff-old',
        driveFileId: 'd1',
        userId: 'alice',
        driveMd5Checksum: 'OLD',
        tags: [{ name: 'acme:q3' }, { name: 'plain-tag' }],
      },
    ]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());

    await run();

    expect(h.pushTagsByFabFileId).toHaveBeenCalledWith('ff1', ['plain-tag'], 0);
    expect(h.pushTagsByFabFileId).not.toHaveBeenCalledWith(
      'ff1',
      expect.arrayContaining(['acme:q3']),
      expect.anything()
    );
  });

  it('flushes reclaimed bytes and recomputes when the DUPLICATE sweep throws part-way (step 4b)', async () => {
    // Step 4b retires too, so it has to sit inside the same try/finally as the ingest loop. Outside it,
    // a throw mid-sweep left the bytes its committed deletes gave back counted against the user
    // forever, and the lake's fileCount overstated.
    h.walkFolder.mockResolvedValue([
      { id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' },
      { id: 'd2', name: 'b.txt', mimeType: 'text/plain', relativePath: 'b.txt' },
    ]);
    setExisting([
      { id: 'ff-a1', driveFileId: 'd1', userId: 'user1', createdAt: '2026-01-01T00:00:00.000Z', tags: [] },
      { id: 'ff-a2', driveFileId: 'd1', userId: 'user1', createdAt: '2026-02-01T00:00:00.000Z', tags: [] },
      { id: 'ff-b1', driveFileId: 'd2', userId: 'user1', createdAt: '2026-01-01T00:00:00.000Z', tags: [] },
      { id: 'ff-b2', driveFileId: 'd2', userId: 'user1', createdAt: '2026-02-01T00:00:00.000Z', tags: [] },
    ]);
    // d1's duplicate retires and reclaims its bytes; d2's unpick then throws mid-sweep.
    h.removeFileFromLake.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('mongo blip'));

    await expect(run()).rejects.toThrow('mongo blip');

    expect(h.deleteFabFile).toHaveBeenCalledTimes(1);
    expect(h.incrementCurrentStorage).toHaveBeenCalledWith('org1', -100, 'session');
    expect(h.recomputeLakeStats).toHaveBeenCalledTimes(1);
  });

  it('does not let a failing stats recompute mask the error on its way to SQS', async () => {
    // The recompute runs in the `finally`, so a throw raised there would REPLACE the original error and
    // send SQS the wrong failure.
    h.walkFolder.mockResolvedValue([{ id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }]);
    setExisting([{ id: 'ff-gone', driveFileId: 'gone', userId: 'user1', tags: [] }]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());
    h.upload.mockRejectedValueOnce(new Error('s3 blip'));
    h.recomputeLakeStats.mockRejectedValue(new Error('aggregate blew up'));

    await expect(run()).rejects.toThrow('s3 blip');
  });

  // The admission contract (#1680). This door resolves its own lake and stamps its own meta-tag, and
  // it creates FabFiles through the manager's direct create - so it is gated nowhere else.
  it('grades the lake once per sync, against the connecting user as owner-to-be', async () => {
    h.walkFolder.mockResolvedValue([
      { id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' },
      { id: 'd2', name: 'b.txt', mimeType: 'text/plain', relativePath: 'b.txt' },
    ]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());

    await run();

    // Once, not per candidate: the lake and the owner-to-be are the same for every file.
    expect(h.assertLakeAdmission).toHaveBeenCalledTimes(1);
    expect(h.assertLakeAdmission).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 'lake1', datalakeTag: 'lake-tag' })],
      [{ userId: 'user1' }],
      expect.anything()
    );
  });

  it('refuses the whole sync cleanly on an admission refusal - no batch, no retry spiral', async () => {
    // A refusal is deterministic (same lever, same chunk policy on every retry), so rethrowing it
    // would spin this message to the DLQ. Recorded as guidance and returned, like the candidate cap.
    h.walkFolder.mockResolvedValue([{ id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }]);
    h.assertLakeAdmission.mockRejectedValue(new BadRequestError('"Lake" requires passages of 1000 tokens'));

    await run();

    expect(h.batchCreate).not.toHaveBeenCalled();
    expect(h.createFabFile).not.toHaveBeenCalled();
    expect(h.fetchDriveFileContent).not.toHaveBeenCalled();
    expect(h.releaseSyncClaim).toHaveBeenCalledWith(
      'conn1',
      'token-claim',
      expect.stringContaining('requires passages of 1000')
    );
  });

  it('lets a non-admission failure from the gate reach SQS for retry', async () => {
    // Only a BadRequestError is a verdict; a settings-store outage is transient and must retry.
    h.walkFolder.mockResolvedValue([{ id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }]);
    h.assertLakeAdmission.mockRejectedValue(new Error('settings store unreachable'));

    await expect(run()).rejects.toThrow('settings store unreachable');
    expect(h.batchCreate).not.toHaveBeenCalled();
  });

  // The origin gate (unattended writes into a curated lake). Mirrors the three admission tests
  // above exactly, because both sit in the same try/catch and must be handled identically.
  it('gates the lake once per sync, against the connecting user as a synthetic admin actor', async () => {
    h.walkFolder.mockResolvedValue([
      { id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' },
      { id: 'd2', name: 'b.txt', mimeType: 'text/plain', relativePath: 'b.txt' },
    ]);
    h.fetchDriveFileContent.mockResolvedValue(okBytes());

    await run();

    // Once, not per candidate: the lake and the owner-to-be are the same for every file.
    expect(h.assertCanWriteDataLakeTags).toHaveBeenCalledTimes(1);
    expect(h.assertCanWriteDataLakeTags).toHaveBeenCalledWith(
      { userId: 'user1', isAdmin: true },
      ['lake-tag'],
      expect.objectContaining({
        db: expect.objectContaining({
          dataLakes: expect.anything(),
          adminSettings: expect.anything(),
          scopedSettings: expect.anything(),
        }),
        unattended: true,
      })
    );
  });

  it('refuses the whole sync cleanly on an origin refusal - no batch, no retry spiral', async () => {
    // A refusal is deterministic (same origin, same policy on every retry), so rethrowing it would
    // spin this message to the DLQ. Recorded as guidance and returned, like the admission refusal.
    h.walkFolder.mockResolvedValue([{ id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }]);
    h.assertCanWriteDataLakeTags.mockRejectedValue(new BadRequestError('"Lake" is curated'));

    await run();

    expect(h.batchCreate).not.toHaveBeenCalled();
    expect(h.createFabFile).not.toHaveBeenCalled();
    expect(h.fetchDriveFileContent).not.toHaveBeenCalled();
    expect(h.releaseSyncClaim).toHaveBeenCalledWith('conn1', 'token-claim', expect.stringContaining('is curated'));
    // The try wraps both the admission and origin gates, so the reason must go on the log line
    // too - without it, on-call cannot tell which gate refused without querying the connection.
    expect(logger.warn).toHaveBeenCalledWith(
      '[driveLakeIngest] data lake refused this sync at admission or authorization',
      expect.objectContaining({ reason: expect.stringContaining('is curated') })
    );
  });

  it('lets a non-origin failure from the gate reach SQS for retry', async () => {
    // Only a BadRequestError is a verdict; a settings-store outage is transient and must retry.
    h.walkFolder.mockResolvedValue([{ id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }]);
    h.assertCanWriteDataLakeTags.mockRejectedValue(new Error('settings store unreachable'));

    await expect(run()).rejects.toThrow('settings store unreachable');
    expect(h.batchCreate).not.toHaveBeenCalled();
  });

  describe('connected folder probe', () => {
    const rateLimited = () => Object.assign(new Error('Rate Limit Exceeded'), { code: 429, response: { status: 429 } });
    const withCursor = () =>
      h.connFindById.mockResolvedValue({
        id: 'conn1',
        targetDataLakeId: 'lake1',
        connectedBy: 'user1',
        organizationId: 'org1',
        driveFolderId: 'FOLDER',
        syncCursor: 'cursor-0',
      });

    it('parks the connection in needs_reconnect when the folder is not found, without walking', async () => {
      h.probeConnectedFolder.mockResolvedValue({ reachable: false, reason: 'not_found' });

      await expect(run({ connectionId: 'conn1' })).resolves.toBeUndefined();

      expect(h.probeConnectedFolder).toHaveBeenCalledWith(expect.anything(), 'FOLDER');
      expect(h.releaseSyncClaim).toHaveBeenCalledWith(
        'conn1',
        'token-claim',
        expect.stringContaining('not found'),
        'needs_reconnect'
      );
      expect(h.walkFolder).not.toHaveBeenCalled();
      expect(h.listChanges).not.toHaveBeenCalled();
      expect(h.sendToQueue).not.toHaveBeenCalled();
    });

    it('parks an incremental connection when the folder is trashed, without pulling changes', async () => {
      withCursor();
      h.probeConnectedFolder.mockResolvedValue({ reachable: false, reason: 'trashed' });

      await run({ connectionId: 'conn1' });

      expect(h.releaseSyncClaim).toHaveBeenCalledWith(
        'conn1',
        'token-claim',
        expect.stringContaining('trash'),
        'needs_reconnect'
      );
      expect(h.listChanges).not.toHaveBeenCalled();
      expect(h.walkFolder).not.toHaveBeenCalled();
    });

    it('parks the connection when Drive denies access to the folder', async () => {
      h.probeConnectedFolder.mockResolvedValue({ reachable: false, reason: 'forbidden' });

      await run({ connectionId: 'conn1' });

      expect(h.releaseSyncClaim).toHaveBeenCalledWith('conn1', 'token-claim', expect.any(String), 'needs_reconnect');
      expect(h.walkFolder).not.toHaveBeenCalled();
    });

    it('defers the sync when the probe is rate limited, without marking needs_reconnect', async () => {
      h.probeConnectedFolder.mockRejectedValue(rateLimited());

      await expect(run({ connectionId: 'conn1' })).resolves.toBeUndefined();

      expect(h.releaseSyncClaim).toHaveBeenCalledWith('conn1', 'token-claim', null);
      expect(h.sendToQueue).toHaveBeenCalledWith(
        'ingest-queue-url',
        { connectionId: 'conn1', redriveCount: 1 },
        expect.any(Number)
      );
      expect(h.sendToQueue.mock.calls[0][2]).toBeGreaterThanOrEqual(60);
      expect(h.walkFolder).not.toHaveBeenCalled();
    });

    it('rethrows a non-throttle probe failure and records it without needs_reconnect', async () => {
      h.probeConnectedFolder.mockRejectedValue(Object.assign(new Error('Backend Error'), { code: 500 }));

      await expect(run({ connectionId: 'conn1' })).rejects.toThrow('Backend Error');

      expect(h.releaseSyncClaim).toHaveBeenCalledWith('conn1', 'token-claim', 'Backend Error');
      expect(h.walkFolder).not.toHaveBeenCalled();
    });

    describe('a 401 from the probe (token rejected)', () => {
      const unauthorized = () => Object.assign(new Error('Invalid Credentials'), { code: 401 });

      it('refreshes the token once and carries on when the retried probe reaches the folder', async () => {
        h.probeConnectedFolder.mockRejectedValueOnce(unauthorized()).mockResolvedValueOnce({ reachable: true });
        h.getValidConnectionDriveAccessToken.mockResolvedValueOnce('stale-token').mockResolvedValueOnce('fresh-token');
        h.walkFolder.mockResolvedValue([]);

        await expect(run({ connectionId: 'conn1' })).resolves.toBeUndefined();

        expect(h.probeConnectedFolder).toHaveBeenCalledTimes(2);
        expect(h.probeConnectedFolder).toHaveBeenNthCalledWith(1, { token: 'stale-token' }, 'FOLDER');
        expect(h.probeConnectedFolder).toHaveBeenNthCalledWith(2, { token: 'fresh-token' }, 'FOLDER');
        expect(h.walkFolder.mock.calls[0]?.[0]).toEqual({ token: 'fresh-token' });
        expect(h.getValidConnectionDriveAccessToken).toHaveBeenCalledTimes(2);
        expect(h.getValidConnectionDriveAccessToken).toHaveBeenLastCalledWith('conn1', expect.anything(), {
          forceRefresh: true,
        });
        expect(h.releaseSyncClaim).not.toHaveBeenCalledWith(
          'conn1',
          expect.anything(),
          expect.anything(),
          'needs_reconnect'
        );
        expect(h.walkFolder).toHaveBeenCalled();
      });

      it('stops quietly, with no SQS retry or needs_reconnect, when the forced refresh finds the grant revoked', async () => {
        h.probeConnectedFolder.mockRejectedValueOnce(unauthorized());
        h.getValidConnectionDriveAccessToken
          .mockResolvedValueOnce('stale-token')
          .mockRejectedValueOnce(new ServerBadRequestError('Google Drive access was revoked - reconnect required'));

        await expect(run({ connectionId: 'conn1' })).resolves.toBeUndefined();

        expect(h.getValidConnectionDriveAccessToken).toHaveBeenLastCalledWith('conn1', expect.anything(), {
          forceRefresh: true,
        });
        expect(h.probeConnectedFolder).toHaveBeenCalledTimes(1);
        expect(h.releaseSyncClaim).not.toHaveBeenCalledWith(
          'conn1',
          expect.anything(),
          expect.anything(),
          'needs_reconnect'
        );
        expect(h.walkFolder).not.toHaveBeenCalled();
        expect(h.sendToQueue).not.toHaveBeenCalled();
      });

      it('settles the adopted batch of a continuation when the grant was revoked', async () => {
        h.probeConnectedFolder.mockRejectedValueOnce(unauthorized());
        h.getValidConnectionDriveAccessToken
          .mockResolvedValueOnce('stale-token')
          .mockRejectedValueOnce(new ServerBadRequestError('Google Drive access was revoked - reconnect required'));
        h.batchFindById.mockResolvedValue({
          id: 'batch1',
          dataLakeId: 'lake1',
          status: 'processing',
          totalFiles: 3,
          skippedFiles: 0,
          files: [{ fabFileId: 'ff-prev' }],
          vectorizedFiles: 0,
          failedFiles: 0,
        });

        await expect(
          run({ connectionId: 'conn1', resumeBatchId: 'batch1', slice: 1, claimToken: 'tok0' })
        ).resolves.toBeUndefined();

        expect(h.finalizeBatchIfComplete).toHaveBeenCalled();
        expect(h.walkFolder).not.toHaveBeenCalled();
      });

      it('flags credential_error and stops quietly when the forced refresh succeeds but Drive 401s again', async () => {
        h.probeConnectedFolder.mockRejectedValueOnce(unauthorized()).mockRejectedValueOnce(unauthorized());

        await expect(run({ connectionId: 'conn1' })).resolves.toBeUndefined();

        expect(h.probeConnectedFolder).toHaveBeenCalledTimes(2);
        expect(h.updateHealth).toHaveBeenCalledWith('conn1', {
          status: 'credential_error',
          lastError: REJECTED_DRIVE_TOKEN_MESSAGE,
        });
        expect(h.walkFolder).not.toHaveBeenCalled();
        expect(h.sendToQueue).not.toHaveBeenCalled();
        expect(h.releaseSyncClaim).not.toHaveBeenCalledWith(
          'conn1',
          expect.anything(),
          expect.anything(),
          'needs_reconnect'
        );
      });

      it('treats a revoked-scope 403 like a 401: one forced refresh, then credential_error', async () => {
        const scopeRevoked = () =>
          Object.assign(new Error('Insufficient Permission'), {
            code: 403,
            errors: [{ reason: 'insufficientPermissions' }],
          });
        h.probeConnectedFolder.mockRejectedValueOnce(scopeRevoked()).mockRejectedValueOnce(scopeRevoked());

        await expect(run({ connectionId: 'conn1' })).resolves.toBeUndefined();

        expect(h.getValidConnectionDriveAccessToken).toHaveBeenLastCalledWith('conn1', expect.anything(), {
          forceRefresh: true,
        });
        expect(h.updateHealth).toHaveBeenCalledWith('conn1', {
          status: 'credential_error',
          lastError: REJECTED_DRIVE_TOKEN_MESSAGE,
        });
        expect(h.sendToQueue).not.toHaveBeenCalled();
      });

      it('stops quietly when the first token fetch already finds the grant revoked', async () => {
        h.getValidConnectionDriveAccessToken.mockRejectedValueOnce(
          new ServerBadRequestError('Google Drive access was revoked - reconnect required')
        );

        await expect(run({ connectionId: 'conn1' })).resolves.toBeUndefined();

        expect(h.probeConnectedFolder).not.toHaveBeenCalled();
        expect(h.walkFolder).not.toHaveBeenCalled();
        expect(h.sendToQueue).not.toHaveBeenCalled();
        // A run with no resumeBatchId must not settle a batch: looking one up by an undefined id would
        // still count as a lookup here, so pin the guard, not just the finalize.
        expect(h.batchFindById).not.toHaveBeenCalled();
        expect(h.finalizeBatchIfComplete).not.toHaveBeenCalled();
      });

      it('settles the adopted batch of a continuation when the first token fetch finds the grant revoked', async () => {
        h.getValidConnectionDriveAccessToken.mockRejectedValueOnce(
          new ServerBadRequestError('Google Drive access was revoked - reconnect required')
        );
        h.batchFindById.mockResolvedValue({
          id: 'batch1',
          dataLakeId: 'lake1',
          status: 'processing',
          totalFiles: 3,
          skippedFiles: 0,
          files: [{ fabFileId: 'ff-prev' }],
          vectorizedFiles: 0,
          failedFiles: 0,
        });

        await expect(
          run({ connectionId: 'conn1', resumeBatchId: 'batch1', slice: 1, claimToken: 'tok0' })
        ).resolves.toBeUndefined();

        expect(h.finalizeBatchIfComplete).toHaveBeenCalled();
        expect(h.probeConnectedFolder).not.toHaveBeenCalled();
      });

      it('rethrows a non-terminal failure of the first token fetch so SQS retries', async () => {
        h.getValidConnectionDriveAccessToken.mockRejectedValueOnce(new Error('Backend Error'));

        await expect(run({ connectionId: 'conn1' })).rejects.toThrow('Backend Error');
        expect(h.probeConnectedFolder).not.toHaveBeenCalled();
      });

      it('rethrows a non-terminal failure of the forced refresh so SQS retries', async () => {
        h.probeConnectedFolder.mockRejectedValueOnce(unauthorized());
        h.getValidConnectionDriveAccessToken
          .mockResolvedValueOnce('stale-token')
          .mockRejectedValueOnce(new Error('Backend Error'));

        await expect(run({ connectionId: 'conn1' })).rejects.toThrow('Backend Error');
      });
    });

    it('logs and returns when the claim was taken away before the park landed', async () => {
      h.probeConnectedFolder.mockResolvedValue({ reachable: false, reason: 'not_found' });
      h.releaseSyncClaim.mockResolvedValue(null);

      await expect(run({ connectionId: 'conn1' })).resolves.toBeUndefined();

      expect(logger.warn).toHaveBeenCalledWith(
        '[driveLakeIngest] claim was taken away before parking; leaving the new owner alone',
        { connectionId: 'conn1' }
      );
      expect(h.walkFolder).not.toHaveBeenCalled();
    });

    it('settles the adopted batch of a continuation whose folder has gone', async () => {
      h.probeConnectedFolder.mockResolvedValue({ reachable: false, reason: 'not_found' });
      h.batchFindById.mockResolvedValue({
        id: 'batch1',
        dataLakeId: 'lake1',
        status: 'processing',
        totalFiles: 3,
        skippedFiles: 0,
        files: [{ fabFileId: 'ff-prev' }],
        vectorizedFiles: 0,
        failedFiles: 0,
      });

      await run({ connectionId: 'conn1', resumeBatchId: 'batch1', slice: 1, claimToken: 'tok0' });

      expect(h.finalizeBatchIfComplete).toHaveBeenCalled();
      expect(h.releaseSyncClaim).toHaveBeenCalledWith(
        'conn1',
        'token-adopt',
        expect.stringContaining('not found'),
        'needs_reconnect'
      );
      expect(h.walkFolder).not.toHaveBeenCalled();
    });
  });

  describe('incremental sync (#2396)', () => {
    const withCursor = (overrides: Record<string, unknown> = {}) =>
      h.connFindById.mockResolvedValue({
        id: 'conn1',
        targetDataLakeId: 'lake1',
        connectedBy: 'user1',
        organizationId: 'org1',
        driveFolderId: 'FOLDER',
        syncCursor: 'cursor-0',
        ...overrides,
      });

    it('establishes a Drive changes cursor after a full walk (first sync - no cursor yet)', async () => {
      h.walkFolder.mockResolvedValue([{ id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }]);
      h.fetchDriveFileContent.mockResolvedValue(okBytes());
      h.getStartPageToken.mockResolvedValue('cursor-1');

      await run();

      expect(h.listChanges).not.toHaveBeenCalled(); // no cursor on the connection yet
      expect(h.getStartPageToken).toHaveBeenCalled();
      expect(h.updateSyncCursor).toHaveBeenCalledWith('conn1', 'cursor-1', expect.any(Date), { fullWalk: true });
    });

    it('does not fail the run when a cursor cannot be established after a full walk', async () => {
      h.walkFolder.mockResolvedValue([{ id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }]);
      h.fetchDriveFileContent.mockResolvedValue(okBytes());
      h.getStartPageToken.mockRejectedValue(new Error('quota'));

      await run();

      expect(h.createFabFile).toHaveBeenCalled(); // the reconcile itself still completed
      expect(h.updateSyncCursor).not.toHaveBeenCalled();
      expect(h.releaseSyncClaim).toHaveBeenCalled();
    });

    it('goes incremental once the connection carries a cursor, and never walks the folder', async () => {
      withCursor();
      h.listChanges.mockResolvedValue({ changes: [], newStartPageToken: 'cursor-1' });

      await run();

      expect(h.walkFolder).not.toHaveBeenCalled();
      expect(h.listChanges).toHaveBeenCalledWith(expect.anything(), 'cursor-0');
    });

    it('an unchanged folder produces no per-file fetches on the second run (O(1) poll)', async () => {
      withCursor();
      setExisting([{ id: 'ff-d1', driveFileId: 'd1' }]);
      h.listChanges.mockResolvedValue({ changes: [], newStartPageToken: 'cursor-1' });

      await run();

      expect(h.walkFolder).not.toHaveBeenCalled();
      expect(h.fetchDriveFileContent).not.toHaveBeenCalled();
      expect(h.createFabFile).not.toHaveBeenCalled();
      expect(h.batchCreate).not.toHaveBeenCalled();
      expect(h.updateSyncCursor).toHaveBeenCalledWith('conn1', 'cursor-1', expect.any(Date), {
        fullWalk: false,
      });
      expect(h.releaseSyncClaim).toHaveBeenCalledWith('conn1', 'token-claim', null);
    });

    it('ingests a new file surfaced by changes.list once its ancestry proves it is under the connected root', async () => {
      withCursor();
      h.listChanges.mockResolvedValue({
        changes: [
          {
            fileId: 'd1',
            removed: false,
            file: { id: 'd1', name: 'a.txt', mimeType: 'text/plain', parents: ['FOLDER'] },
          },
        ],
        newStartPageToken: 'cursor-1',
      });
      h.fetchDriveFileContent.mockResolvedValue(okBytes());

      await run();

      expect(h.isUnderRoot).toHaveBeenCalledWith(expect.anything(), ['FOLDER'], 'FOLDER', expect.anything());
      expect(h.createFabFile).toHaveBeenCalledWith(expect.objectContaining({ driveFileId: 'd1' }), expect.anything());
      expect(h.updateSyncCursor).toHaveBeenCalledWith('conn1', 'cursor-1', expect.any(Date), {
        fullWalk: false,
      });
    });

    // The full-walk arm pins this too, but the two arms reach createFabFile through different
    // Drive reads: the changes feed has its own field list and its own DriveFile mapping, so
    // `createdTime` can fall out of the incremental path alone and leave every file a re-sync
    // brings in undated, with the full-walk test still green.
    it('carries the Drive vintage pair into createFabFile on the incremental arm too', async () => {
      withCursor();
      h.listChanges.mockResolvedValue({
        changes: [
          {
            fileId: 'd1',
            removed: false,
            file: {
              id: 'd1',
              name: 'Quarterly review',
              mimeType: 'application/vnd.google-apps.document',
              parents: ['FOLDER'],
              createdTime: '2019-03-04T09:15:00.000Z',
            },
          },
        ],
        newStartPageToken: 'cursor-1',
      });
      h.fetchDriveFileContent.mockResolvedValue(okBytes());

      await run();

      expect(h.createFabFile).toHaveBeenCalledWith(
        expect.objectContaining({
          driveFileId: 'd1',
          documentDate: new Date('2019-03-04T09:15:00.000Z'),
          documentDateSource: DocumentDateSource.DRIVE_CREATED,
        }),
        expect.anything()
      );
    });

    it('ignores a changed file that does not resolve under the connected root (Drive-wide feed, folder-scoped lake)', async () => {
      withCursor();
      h.listChanges.mockResolvedValue({
        changes: [
          {
            fileId: 'elsewhere',
            removed: false,
            file: { id: 'elsewhere', name: 'other.txt', mimeType: 'text/plain', parents: ['SOME_OTHER_FOLDER'] },
          },
        ],
        newStartPageToken: 'cursor-1',
      });
      h.isUnderRoot.mockResolvedValue(false);

      await run();

      expect(h.createFabFile).not.toHaveBeenCalled();
      expect(h.updateSyncCursor).toHaveBeenCalledWith('conn1', 'cursor-1', expect.any(Date), {
        fullWalk: false,
      });
    });

    it('deletes a previously-tracked file Drive confirms is trashed (present with trashed: true)', async () => {
      withCursor();
      setExisting([{ id: 'ff-d1', driveFileId: 'd1', userId: 'user1' }]);
      h.listChanges.mockResolvedValue({
        changes: [
          {
            fileId: 'd1',
            removed: false,
            file: { id: 'd1', name: 'a.txt', mimeType: 'text/plain', trashed: true },
          },
        ],
        newStartPageToken: 'cursor-1',
      });

      await run();

      expect(h.removeFileFromLake).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'ff-d1',
        expect.anything(),
        { origin: 'connector' }
      );
      expect(h.deleteFabFile).toHaveBeenCalledWith('user1', { id: 'ff-d1' }, expect.anything());
      expect(h.updateSyncCursor).toHaveBeenCalledWith('conn1', 'cursor-1', expect.any(Date), {
        fullWalk: false,
      });
    });

    it('unpicks, but does NOT delete, tracked files whose removal Drive did not confirm (bare removed: true)', async () => {
      // `removed: true` with no `file` also means the connecting user LOST ACCESS to the file, and the
      // two are indistinguishable from the feed. A revoked share on the connected folder arrives as one
      // such entry per tracked file, so an all-or-nothing guard is not enough: whenever even one tracked
      // file stays visible (the user's own upload, a domain-wide share), every other file would be
      // permanently deleted. Unconfirmed removals are unpicked only - reversible - and the disconnect
      // sweep deletes the orphan later.
      withCursor();
      setExisting([
        { id: 'ff-d1', driveFileId: 'd1', userId: 'user1' },
        { id: 'ff-d2', driveFileId: 'd2', userId: 'user1' },
        { id: 'ff-d3', driveFileId: 'd3', userId: 'user1' },
      ]);
      h.listChanges.mockResolvedValue({
        changes: [
          { fileId: 'd1', removed: true },
          { fileId: 'd2', removed: true },
        ],
        newStartPageToken: 'cursor-1',
      });

      await run();

      expect(h.deleteFabFile).not.toHaveBeenCalled();
      expect(h.removeFileFromLake).toHaveBeenCalledTimes(2);
      expect(h.removeFileFromLake).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'ff-d1',
        expect.anything(),
        { origin: 'connector' }
      );
      expect(h.removeFileFromLake).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'ff-d2',
        expect.anything(),
        { origin: 'connector' }
      );
      expect(h.updateSyncCursor).toHaveBeenCalledWith('conn1', 'cursor-1', expect.any(Date), {
        fullWalk: false,
      });
    });

    it('still deletes a single confirmed-tracked file when the lake holds more than one', async () => {
      // A positive confirmation is not swallowed just because other tracked files survive alongside.
      withCursor();
      setExisting([
        { id: 'ff-d1', driveFileId: 'd1', userId: 'user1' },
        { id: 'ff-d2', driveFileId: 'd2', userId: 'user1' },
      ]);
      h.listChanges.mockResolvedValue({
        changes: [
          {
            fileId: 'd1',
            removed: false,
            file: { id: 'd1', name: 'a.txt', mimeType: 'text/plain', trashed: true },
          },
        ],
        newStartPageToken: 'cursor-1',
      });

      await run();

      expect(h.removeFileFromLake).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'ff-d1',
        expect.anything(),
        { origin: 'connector' }
      );
      expect(h.deleteFabFile).toHaveBeenCalledWith('user1', { id: 'ff-d1' }, expect.anything());
      expect(h.updateSyncCursor).toHaveBeenCalledWith('conn1', 'cursor-1', expect.any(Date), {
        fullWalk: false,
      });
    });

    it('clears not-ingested rows for files that left the folder, tracked or not', async () => {
      // `skipped` never ingested, so it has no FabFile and only the untracked arm can report it.
      withCursor();
      setExisting([{ id: 'ff-d1', driveFileId: 'd1', userId: 'user1' }]);
      h.listChanges.mockResolvedValue({
        changes: [
          { fileId: 'skipped', removed: true },
          { fileId: 'd1', removed: true },
        ],
        newStartPageToken: 'cursor-1',
      });

      await run();

      expect(h.clearSkipSources).toHaveBeenCalledWith('lake1', 'google_drive', ['skipped', 'd1']);
      expect(h.pruneMissingSkips).not.toHaveBeenCalled();
    });

    it('still ingests the adds in a window that also carries an unconfirmed removal', async () => {
      // A mixed window must not let the removal handling swallow the adds (the removed all-or-nothing
      // guard this replaced dropped `pureAdds`/`changed` when it fired).
      withCursor();
      setExisting([{ id: 'ff-d1', driveFileId: 'd1', userId: 'user1' }]);
      h.listChanges.mockResolvedValue({
        changes: [
          { fileId: 'd1', removed: true },
          {
            fileId: 'd2',
            removed: false,
            file: { id: 'd2', name: 'b.txt', mimeType: 'text/plain', parents: ['FOLDER'] },
          },
        ],
        newStartPageToken: 'cursor-1',
      });
      h.fetchDriveFileContent.mockResolvedValue(okBytes());

      await run();

      expect(h.createFabFile).toHaveBeenCalledWith(expect.objectContaining({ driveFileId: 'd2' }), expect.anything());
      expect(h.removeFileFromLake).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'ff-d1',
        expect.anything(),
        { origin: 'connector' }
      );
      expect(h.deleteFabFile).not.toHaveBeenCalled();
    });

    it('prunes a previously-tracked file that moved out of the connected tree (still live in Drive, no longer here)', async () => {
      withCursor();
      setExisting([{ id: 'ff-d1', driveFileId: 'd1', userId: 'user1' }]);
      h.listChanges.mockResolvedValue({
        changes: [
          {
            fileId: 'd1',
            removed: false,
            file: { id: 'd1', name: 'a.txt', mimeType: 'text/plain', parents: ['ELSEWHERE'] },
          },
        ],
        newStartPageToken: 'cursor-1',
      });
      h.isUnderRoot.mockResolvedValue(false);

      await run();

      expect(h.removeFileFromLake).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'ff-d1',
        expect.anything(),
        { origin: 'connector' }
      );
      expect(h.deleteFabFile).toHaveBeenCalledWith('user1', { id: 'ff-d1' }, expect.anything());
    });

    it('falls back to a full walk when the stored cursor is invalid, and re-establishes a fresh one', async () => {
      withCursor({ syncCursor: 'stale-cursor' });
      h.listChanges.mockRejectedValue(new Error('invalid token'));
      h.isDriveInvalidCursorError.mockReturnValue(true);
      h.walkFolder.mockResolvedValue([{ id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }]);
      h.fetchDriveFileContent.mockResolvedValue(okBytes());
      h.getStartPageToken.mockResolvedValue('fresh-cursor');

      await run();

      expect(h.walkFolder).toHaveBeenCalled();
      expect(h.createFabFile).toHaveBeenCalledWith(expect.objectContaining({ driveFileId: 'd1' }), expect.anything());
      expect(h.updateSyncCursor).toHaveBeenCalledWith('conn1', 'fresh-cursor', expect.any(Date), {
        fullWalk: true,
      });
    });

    it('rethrows a changes.list failure that is not an invalid-cursor error rather than silently falling back', async () => {
      withCursor();
      h.listChanges.mockRejectedValue(new Error('network blip'));

      await expect(run()).rejects.toThrow('network blip');
      expect(h.walkFolder).not.toHaveBeenCalled();
    });

    it('bypasses an existing cursor and forces a full walk when forceFullWalk is set (manual Re-sync)', async () => {
      withCursor();
      h.walkFolder.mockResolvedValue([{ id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }]);
      h.fetchDriveFileContent.mockResolvedValue(okBytes());

      await run({ connectionId: 'conn1', forceFullWalk: true });

      expect(h.listChanges).not.toHaveBeenCalled();
      expect(h.walkFolder).toHaveBeenCalled();
    });

    it('keeps a forced full walk in full mode across a continuation slice, even with a valid stored cursor', async () => {
      // The bug this guards: syncCursor never advances mid-chain, so a continuation slice that
      // re-derived its mode from the connection's (still valid, unadvanced) cursor would wrongly go
      // incremental and silently truncate the "Re-sync everything" the user explicitly asked for.
      withCursor(); // a valid cursor is already stored - would normally win the incremental branch
      h.walkFolder.mockResolvedValue([
        { id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' },
        { id: 'd2', name: 'b.txt', mimeType: 'text/plain', relativePath: 'b.txt' },
      ]);
      h.fetchDriveFileContent.mockResolvedValue(okBytes());

      await run({ connectionId: 'conn1', forceFullWalk: true }, contextAllowingFiles(1));

      expect(h.listChanges).not.toHaveBeenCalled();
      expect(h.sendToQueue).toHaveBeenCalledWith(
        'ingest-queue-url',
        expect.objectContaining({ connectionId: 'conn1', resumeBatchId: 'batch1', forceFullWalk: true })
      );
    });

    it('retires EVERY stored copy of a confirmed-removed driveFileId, not just the newest', async () => {
      // The full-walk arm unpicks every copy; this arm used to take newestCopyOf only. The duplicate
      // sweep deliberately skips an id gone from the folder, and Drive never mentions a removed id
      // again - so an older copy missed here would stay a live lake member forever, holding content
      // the user deleted from Drive.
      withCursor();
      setExisting([
        { id: 'ff-older', driveFileId: 'd1', userId: 'user1', createdAt: '2026-01-01T00:00:00.000Z' },
        { id: 'ff-newest', driveFileId: 'd1', userId: 'user1', createdAt: '2026-02-01T00:00:00.000Z' },
      ]);
      h.listChanges.mockResolvedValue({
        changes: [
          {
            fileId: 'd1',
            removed: false,
            file: { id: 'd1', name: 'a.txt', mimeType: 'text/plain', trashed: true },
          },
        ],
        newStartPageToken: 'cursor-1',
      });

      await run();

      expect(h.removeFileFromLake).toHaveBeenCalledTimes(2);
      expect(h.removeFileFromLake).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'ff-older',
        expect.anything(),
        { origin: 'connector' }
      );
      expect(h.removeFileFromLake).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'ff-newest',
        expect.anything(),
        { origin: 'connector' }
      );
      // Both copies are deleted as their owner - every stored copy of a removed id leaves the lake.
      expect(h.deleteFabFile).toHaveBeenCalledTimes(2);
      expect(h.deleteFabFile).toHaveBeenCalledWith('user1', { id: 'ff-older' }, expect.anything());
      expect(h.deleteFabFile).toHaveBeenCalledWith('user1', { id: 'ff-newest' }, expect.anything());
    });

    it('holds the cursor back when an ancestry check could not be resolved this run', async () => {
      // The feed reports a modification ONCE. Advancing past an entry this run could not decide would
      // put it permanently behind the cursor, so the file would sit missing until a human re-synced.
      withCursor();
      h.listChanges.mockResolvedValue({
        changes: [
          {
            fileId: 'd1',
            removed: false,
            file: { id: 'd1', name: 'a.txt', mimeType: 'text/plain', parents: ['FOLDER'] },
          },
        ],
        newStartPageToken: 'cursor-1',
      });
      h.isUnderRoot.mockRejectedValue(new Error('rate limited'));

      await run();

      expect(h.createFabFile).not.toHaveBeenCalled();
      expect(h.updateSyncCursor).not.toHaveBeenCalled();
      expect(h.releaseSyncClaim).toHaveBeenCalledWith('conn1', 'token-claim', null);
    });

    it('takes the baseline cursor BEFORE the walk, so a file created mid-walk is not lost by both modes', async () => {
      // Taken afterwards, a file created after its parent folder was listed is in neither the walk's
      // result nor the first incremental pull. Taken first, the pull merely replays covered changes.
      h.walkFolder.mockImplementation(async () => {
        expect(h.getStartPageToken).toHaveBeenCalled();
        return [{ id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }];
      });
      h.fetchDriveFileContent.mockResolvedValue(okBytes());
      h.getStartPageToken.mockResolvedValue('cursor-1');

      await run();

      expect(h.updateSyncCursor).toHaveBeenCalledWith('conn1', 'cursor-1', expect.any(Date), { fullWalk: true });
    });

    it('does not advance the cursor when the chain stops short (claim lost mid-slice)', async () => {
      // A run that never finishes applying its delta must not advance past it - the next scheduled
      // poll relies on going incremental from the SAME cursor to pick the remainder back up.
      withCursor();
      h.listChanges.mockResolvedValue({
        changes: [
          {
            fileId: 'd1',
            removed: false,
            file: { id: 'd1', name: 'a.txt', mimeType: 'text/plain', parents: ['FOLDER'] },
          },
        ],
        newStartPageToken: 'cursor-1',
      });
      h.fetchDriveFileContent.mockResolvedValue(okBytes());
      h.renewSyncClaim.mockResolvedValue(null); // claim lost -> chain ends without finishing

      await run({ connectionId: 'conn1' }, contextWithNoBudget());

      expect(h.updateSyncCursor).not.toHaveBeenCalled();
    });
  });
});

describe('classifyDriveChanges', () => {
  const drive = {} as never;
  const logger = { warn: vi.fn() };

  beforeEach(() => vi.clearAllMocks());

  it('adds a new file once its ancestry resolves under the root', async () => {
    h.isUnderRoot.mockResolvedValue(true);
    const result = await classifyDriveChanges(
      drive,
      [{ fileId: 'd1', removed: false, file: { id: 'd1', name: 'a.txt', mimeType: 'text/plain', parents: ['ROOT'] } }],
      'ROOT',
      () => undefined,
      logger
    );
    expect(result).toEqual({
      adds: [{ id: 'd1', name: 'a.txt', mimeType: 'text/plain', relativePath: 'a.txt' }],
      changed: [],
      removedFileIds: [],
      unconfirmedRemovalIds: [],
      untrackedGoneIds: [],
      ambiguous: 0,
    });
  });

  it('never adds a new file whose ancestry does not resolve under the root', async () => {
    h.isUnderRoot.mockResolvedValue(false);
    const result = await classifyDriveChanges(
      drive,
      [
        {
          fileId: 'd1',
          removed: false,
          file: { id: 'd1', name: 'a.txt', mimeType: 'text/plain', parents: ['ELSEWHERE'] },
        },
      ],
      'ROOT',
      () => undefined,
      logger
    );
    expect(result.adds).toEqual([]);
    expect(result.untrackedGoneIds).toEqual(['d1']);
  });

  it('reports an untracked file Drive confirms trashed as gone, for the not-ingested list', async () => {
    const result = await classifyDriveChanges(
      drive,
      [{ fileId: 'd1', removed: false, file: { id: 'd1', name: 'a.txt', mimeType: 'text/plain', trashed: true } }],
      'ROOT',
      () => undefined,
      logger
    );
    expect(result.untrackedGoneIds).toEqual(['d1']);
    expect(result.removedFileIds).toEqual([]);
  });

  it('leaves an untracked file out of untrackedGoneIds when its ancestry check fails', async () => {
    h.isUnderRoot.mockRejectedValue(new Error('drive blip'));
    const result = await classifyDriveChanges(
      drive,
      [{ fileId: 'd1', removed: false, file: { id: 'd1', name: 'a.txt', mimeType: 'text/plain', parents: ['X'] } }],
      'ROOT',
      () => undefined,
      logger
    );
    expect(result.untrackedGoneIds).toEqual([]);
    expect(result.ambiguous).toBe(1);
  });

  it('ignores a new (never-tracked) file that Drive reports removed - nothing to add or prune', async () => {
    const result = await classifyDriveChanges(
      drive,
      [{ fileId: 'd1', removed: true }],
      'ROOT',
      () => undefined,
      logger
    );
    // Nothing to add or unpick, but a not-ingested row for it (if the sync skipped it) must go.
    expect(result).toEqual({
      adds: [],
      changed: [],
      removedFileIds: [],
      unconfirmedRemovalIds: [],
      untrackedGoneIds: ['d1'],
      ambiguous: 0,
    });
    expect(h.isUnderRoot).not.toHaveBeenCalled();
  });

  it('never classifies a folder change entry as an add (folders are not ingest candidates)', async () => {
    const result = await classifyDriveChanges(
      drive,
      [
        {
          fileId: 'f1',
          removed: false,
          file: { id: 'f1', name: 'Sub', mimeType: 'application/vnd.google-apps.folder' },
        },
      ],
      'ROOT',
      () => undefined,
      logger
    );
    expect(result.adds).toEqual([]);
    expect(h.isUnderRoot).not.toHaveBeenCalled();
  });

  it('marks a tracked file an UNCONFIRMED removal on a bare Drive removal without checking ancestry', async () => {
    // `removed: true` with no `file` also means the caller lost access - indistinguishable here - so it
    // must not land in the delete list, and there is nothing to ancestry-check.
    const result = await classifyDriveChanges(
      drive,
      [{ fileId: 'd1', removed: true }],
      'ROOT',
      id => (id === 'd1' ? { driveMd5Checksum: 'A' } : undefined),
      logger
    );
    expect(result.removedFileIds).toEqual([]);
    expect(result.unconfirmedRemovalIds).toEqual(['d1']);
    expect(h.isUnderRoot).not.toHaveBeenCalled();
  });

  it('marks a tracked file a CONFIRMED removal when Drive still shows it trashed', async () => {
    const result = await classifyDriveChanges(
      drive,
      [{ fileId: 'd1', removed: false, file: { id: 'd1', name: 'a.txt', mimeType: 'text/plain', trashed: true } }],
      'ROOT',
      id => (id === 'd1' ? { driveMd5Checksum: 'A' } : undefined),
      logger
    );
    expect(result.removedFileIds).toEqual(['d1']);
    expect(result.unconfirmedRemovalIds).toEqual([]);
    expect(h.isUnderRoot).not.toHaveBeenCalled();
  });

  it('marks a tracked file removed when it moved out of the connected tree (still live elsewhere)', async () => {
    h.isUnderRoot.mockResolvedValue(false);
    const result = await classifyDriveChanges(
      drive,
      [
        {
          fileId: 'd1',
          removed: false,
          file: { id: 'd1', name: 'a.txt', mimeType: 'text/plain', parents: ['ELSEWHERE'] },
        },
      ],
      'ROOT',
      id => (id === 'd1' ? { driveMd5Checksum: 'A' } : undefined),
      logger
    );
    expect(result.removedFileIds).toEqual(['d1']);
    expect(result.changed).toEqual([]);
  });

  it('marks a tracked file changed when its content moved and it is still under the root', async () => {
    h.isUnderRoot.mockResolvedValue(true);
    const result = await classifyDriveChanges(
      drive,
      [
        {
          fileId: 'd1',
          removed: false,
          file: { id: 'd1', name: 'a.txt', mimeType: 'text/plain', md5Checksum: 'NEW', parents: ['ROOT'] },
        },
      ],
      'ROOT',
      id => (id === 'd1' ? { driveMd5Checksum: 'OLD' } : undefined),
      logger
    );
    // parents is ancestry-only metadata used to resolve isUnderRoot; it does not carry through to the
    // emitted candidate, matching the plain WalkedDriveFile shape a full walk would have produced.
    expect(result.changed).toEqual([
      { id: 'd1', name: 'a.txt', mimeType: 'text/plain', md5Checksum: 'NEW', relativePath: 'a.txt' },
    ]);
    expect(result.removedFileIds).toEqual([]);
  });

  it('leaves a tracked file untouched (does not evict it) when its ancestry check fails transiently', async () => {
    // A rate limit/5xx/network blip mid ancestry-walk must NOT be read as "moved out of the tree" -
    // that would silently evict a still-live file from the lake (see isUnderRoot's doc comment).
    h.isUnderRoot.mockRejectedValue(new Error('rate limited'));
    const result = await classifyDriveChanges(
      drive,
      [{ fileId: 'd1', removed: false, file: { id: 'd1', name: 'a.txt', mimeType: 'text/plain', parents: ['ROOT'] } }],
      'ROOT',
      id => (id === 'd1' ? { driveMd5Checksum: 'A' } : undefined),
      logger
    );
    expect(result).toEqual({
      adds: [],
      changed: [],
      removedFileIds: [],
      unconfirmedRemovalIds: [],
      untrackedGoneIds: [],
      ambiguous: 1,
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('tracked file'),
      expect.objectContaining({ fileId: 'd1' })
    );
  });

  it('excludes a new file (does not add it) when its ancestry check fails transiently', async () => {
    h.isUnderRoot.mockRejectedValue(new Error('rate limited'));
    const result = await classifyDriveChanges(
      drive,
      [{ fileId: 'd1', removed: false, file: { id: 'd1', name: 'a.txt', mimeType: 'text/plain', parents: ['ROOT'] } }],
      'ROOT',
      () => undefined,
      logger
    );
    expect(result).toEqual({
      adds: [],
      changed: [],
      removedFileIds: [],
      unconfirmedRemovalIds: [],
      untrackedGoneIds: [],
      ambiguous: 1,
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('new file'),
      expect.objectContaining({ fileId: 'd1' })
    );
  });

  it('is a no-op for a tracked file under the root whose content did not actually change', async () => {
    h.isUnderRoot.mockResolvedValue(true);
    const result = await classifyDriveChanges(
      drive,
      [
        {
          fileId: 'd1',
          removed: false,
          file: { id: 'd1', name: 'a.txt', mimeType: 'text/plain', md5Checksum: 'SAME', parents: ['ROOT'] },
        },
      ],
      'ROOT',
      id => (id === 'd1' ? { driveMd5Checksum: 'SAME' } : undefined),
      logger
    );
    expect(result).toEqual({
      adds: [],
      changed: [],
      removedFileIds: [],
      unconfirmedRemovalIds: [],
      untrackedGoneIds: [],
      ambiguous: 0,
    });
  });

  it('collapses repeated entries for one fileId to the last one (the feed is a log, not a snapshot)', async () => {
    // Drive only collapses records WITHIN a page, so a file edited either side of a page boundary
    // arrives twice. Un-collapsed, a never-tracked id would be pushed into `adds` twice and ingest as
    // two FabFiles for one Drive file.
    h.isUnderRoot.mockResolvedValue(true);
    const result = await classifyDriveChanges(
      drive,
      [
        {
          fileId: 'd1',
          removed: false,
          file: { id: 'd1', name: 'old.txt', mimeType: 'text/plain', parents: ['ROOT'] },
        },
        {
          fileId: 'd1',
          removed: false,
          file: { id: 'd1', name: 'new.txt', mimeType: 'text/plain', parents: ['ROOT'] },
        },
      ],
      'ROOT',
      () => undefined,
      logger
    );
    expect(result.adds).toEqual([{ id: 'd1', name: 'new.txt', mimeType: 'text/plain', relativePath: 'new.txt' }]);
  });

  it('emits a removed fileId only once when the feed reports it more than once', async () => {
    // A doubled removal makes the second removeFileFromLake throw NotFoundError mid-prune, outside
    // the try that settles reclaimed bytes - so the whole run aborts and retries to the DLQ. Last
    // wins, so a trash record followed by a bare removal in one window is the unconfirmed signal
    // (a caller that merely lost access emits the bare one), and it must appear exactly once.
    const result = await classifyDriveChanges(
      drive,
      [
        { fileId: 'd1', removed: false, file: { id: 'd1', name: 'a.txt', mimeType: 'text/plain', trashed: true } },
        { fileId: 'd1', removed: true },
      ],
      'ROOT',
      id => (id === 'd1' ? { driveMd5Checksum: 'A' } : undefined),
      logger
    );
    expect(result.unconfirmedRemovalIds).toEqual(['d1']);
    expect(result.removedFileIds).toEqual([]);
  });

  it('takes the LAST entry per fileId, so a file edited and then bare-removed classifies as an unconfirmed removal', async () => {
    h.isUnderRoot.mockResolvedValue(true);
    const result = await classifyDriveChanges(
      drive,
      [
        {
          fileId: 'd1',
          removed: false,
          file: { id: 'd1', name: 'a.txt', mimeType: 'text/plain', md5Checksum: 'NEW', parents: ['ROOT'] },
        },
        { fileId: 'd1', removed: true },
      ],
      'ROOT',
      id => (id === 'd1' ? { driveMd5Checksum: 'OLD' } : undefined),
      logger
    );
    expect(result.unconfirmedRemovalIds).toEqual(['d1']);
    expect(result.removedFileIds).toEqual([]);
    expect(result.changed).toEqual([]);
  });

  it('counts one ambiguous entry per unresolved candidate, and still applies the resolvable ones', async () => {
    h.isUnderRoot.mockImplementation(async (_drive: never, parents: string[]) => {
      if (parents[0] === 'FLAKY') throw new Error('rate limited');
      return true;
    });
    const result = await classifyDriveChanges(
      drive,
      [
        { fileId: 'ok', removed: false, file: { id: 'ok', name: 'a.txt', mimeType: 'text/plain', parents: ['ROOT'] } },
        {
          fileId: 'bad',
          removed: false,
          file: { id: 'bad', name: 'b.txt', mimeType: 'text/plain', parents: ['FLAKY'] },
        },
      ],
      'ROOT',
      () => undefined,
      logger
    );
    expect(result.adds.map(f => f.id)).toEqual(['ok']);
    expect(result.ambiguous).toBe(1);
  });
});

describe('hasDriveFileChanged', () => {
  it('uses md5 when both sides carry it (native files)', () => {
    expect(hasDriveFileChanged({ driveMd5Checksum: 'A' }, { md5Checksum: 'A' })).toBe(false);
    expect(hasDriveFileChanged({ driveMd5Checksum: 'A' }, { md5Checksum: 'B' })).toBe(true);
  });

  it('falls back to modifiedTime for Google Editors files (no md5), strict-newer only', () => {
    // The Editors path is the entire reason the function exists: Docs/Sheets/Slides carry no md5.
    const prior = { driveModifiedTime: '2026-01-01T00:00:00.000Z' };
    expect(hasDriveFileChanged(prior, { modifiedTime: '2026-01-02T00:00:00.000Z' })).toBe(true);
    // Same timestamp (re-listed but unedited) is NOT a change.
    expect(hasDriveFileChanged(prior, { modifiedTime: '2026-01-01T00:00:00.000Z' })).toBe(false);
    // An older fresh timestamp is never treated as a change.
    expect(hasDriveFileChanged(prior, { modifiedTime: '2025-12-31T00:00:00.000Z' })).toBe(false);
  });

  it('accepts a Date-typed prior modifiedTime (as stored on the FabFile row)', () => {
    const prior = { driveModifiedTime: new Date('2026-01-01T00:00:00.000Z') };
    expect(hasDriveFileChanged(prior, { modifiedTime: '2026-01-02T00:00:00.000Z' })).toBe(true);
  });

  it('prefers md5 even when a modifiedTime is also present (mixed signals)', () => {
    // Both signals available: md5 is exact, so it wins and a moved modifiedTime does not override it.
    expect(
      hasDriveFileChanged(
        { driveMd5Checksum: 'A', driveModifiedTime: '2026-01-01T00:00:00.000Z' },
        { md5Checksum: 'A', modifiedTime: '2026-06-01T00:00:00.000Z' }
      )
    ).toBe(false);
  });

  it('is conservative when only one side has a comparable signal', () => {
    // Fresh has md5 but the prior row predates provenance (no md5, no modifiedTime): cannot prove
    // staleness, so never churn.
    expect(hasDriveFileChanged({}, { md5Checksum: 'A' })).toBe(false);
    // Fresh has md5, prior has ONLY modifiedTime: no comparable pair, still conservative.
    expect(hasDriveFileChanged({ driveModifiedTime: '2026-01-01T00:00:00.000Z' }, { md5Checksum: 'A' })).toBe(false);
  });
});
