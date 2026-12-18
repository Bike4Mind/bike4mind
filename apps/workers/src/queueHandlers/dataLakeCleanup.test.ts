import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestError } from '@bike4mind/utils';

// Passthrough the wrapper so we drive the raw handler directly.
vi.mock('@bike4mind/server-utils/queueHandlers/utils', () => ({
  dispatchWithLogger: (fn: (...a: unknown[]) => unknown) => fn,
}));

const h = vi.hoisted(() => ({
  cleanup: vi.fn(),
  beginPurgeExecution: vi.fn(),
  hardDeleteWithChunks: vi.fn(),
  findById: vi.fn(),
  releasePurgingToDeleted: vi.fn(),
  openSearchRetrievalIndex: vi.fn(() => ({ removeForDataLake: vi.fn() })),
  selfHostOpenSearchEnabled: vi.fn(() => false),
  releaseDriveConnectionForLake: vi.fn(),
  releaseGitHubLakeConnectionForLake: vi.fn(),
  stampLakeMemoryPurge: vi.fn(),
  shredPrincipalMemory: vi.fn(),
  getFilesStorage: vi.fn(() => ({ delete: vi.fn() })),
}));
vi.mock('@bike4mind/database', () => ({
  dataLakeRepository: {
    findByDatalakeTags: vi.fn().mockResolvedValue([]),
    findById: h.findById,
    beginPurgeExecution: h.beginPurgeExecution,
    releasePurgingToDeleted: h.releasePurgingToDeleted,
    stampLakeMemoryPurge: h.stampLakeMemoryPurge,
  },
  memoryLedgerRepository: {},
  memoryPrincipalKeyRepository: {},
  dataLakeBatchRepository: {},
  dataLakeAccessGrantRepository: {},
  dataLakeProposalRepository: {},
  lakeDigestSubscriptionRepository: {},
  dataLakeFindingRepository: {},
  dataLakeCorpusActionRepository: {},
  dataLakeResearchConfigRepository: {},
  dataLakeResearchRunRepository: {},
  lakeMembershipDecisionRepository: {},
  lakeSkippedFileRepository: {},
  lakeConfigSnapshotRepository: {},
  lakeConfigUndoClaimRepository: {},
  fabFileRepository: {
    hardDeleteWithChunks: h.hardDeleteWithChunks,
    setOwnerOrganizationIfUnchanged: vi.fn().mockResolvedValue(true),
  },
  userRepository: {
    findById: vi.fn().mockResolvedValue(null),
    incrementCurrentStorage: vi.fn().mockResolvedValue(undefined),
  },
  organizationRepository: {
    findById: vi.fn().mockResolvedValue(null),
    incrementCurrentStorage: vi.fn().mockResolvedValue(undefined),
  },
  fabFileChunkRepository: {},
}));
vi.mock('@bike4mind/services', () => ({
  dataLakeService: { cleanupDeletedDataLake: h.cleanup, openSearchRetrievalIndex: h.openSearchRetrievalIndex },
}));
vi.mock('@bike4mind/fab-pipeline', () => ({ FabFileChunkSearchIndex: {} }));
vi.mock('@bike4mind/db-core', () => ({ selfHostOpenSearchEnabled: h.selfHostOpenSearchEnabled }));
vi.mock('@bike4mind/server-utils/integrations/google/drive/common', () => ({
  releaseDriveConnectionForLake: h.releaseDriveConnectionForLake,
}));
// The real module chains into @octokit (ESM), which this suite has no reason to load - mock it at
// its own boundary like the Drive release above.
vi.mock('@bike4mind/server-utils/integrations/github/dataLake/githubLakeConnection', () => ({
  releaseGitHubLakeConnectionForLake: h.releaseGitHubLakeConnectionForLake,
}));
vi.mock('@bike4mind/server-utils/memory/ledgerMemoryStore', () => ({ shredPrincipalMemory: h.shredPrincipalMemory }));
vi.mock('@bike4mind/server-utils/memory/factCipher', () => ({ createKeyProvider: () => ({}) }));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({ getFilesStorage: h.getFilesStorage }));

import { dispatch } from './dataLakeCleanup';

const logger = { warn: vi.fn(), error: vi.fn(), log: vi.fn(), info: vi.fn(), updateMetadata: vi.fn() } as never;
const makeEvent = (body: unknown) => ({ Records: [{ body: JSON.stringify(body) }] }) as never;
const legacyPayload = { dataLakeId: 'lake1', actor: { userId: 'u1', isAdmin: false } };
// A redelivered message can be refused after a newer purge claimed the lake, so the release must be
// keyed to the claim this message was accepted under.
const payload = { ...legacyPayload, purgeClaimId: 'claim-a' };

describe('dataLakeCleanup consumer', () => {
  beforeEach(() => vi.clearAllMocks());

  it('parses the message and runs the cleanup service with the lake repos + logger', async () => {
    h.cleanup.mockResolvedValue(undefined);
    await dispatch(makeEvent(payload), {} as never, logger);
    expect(h.cleanup).toHaveBeenCalledWith(
      { userId: 'u1', isAdmin: false },
      'lake1',
      expect.objectContaining({
        db: expect.objectContaining({
          dataLakes: expect.anything(),
          fabFileChunks: expect.anything(),
          // The acquisition queue is swept alongside the grants (#1671) - a proposal outliving its
          // lake is unreviewable, so an unwired repo here would leave orphans behind every purge.
          dataLakeProposals: expect.anything(),
          // Same reason, and asserted for a sharper one: the service reaches this port through `?.`,
          // so an unwired repo is a silent no-op that typechecks forever. This is the only place
          // that can tell "swept" from "never ran".
          lakeMembershipDecisions: expect.anything(),
          // And the research slice (#1682), reached through `?.` for the same reason: a saved config
          // targeting a purged lake could only ever fail, and its run history has no reader left.
          dataLakeResearchConfigs: expect.anything(),
          dataLakeResearchRuns: expect.anything(),
          // And the detected findings (#3039), reached through `?.` for the same reason again.
          // This port carries a retention obligation the others do not: it sweeps the excerpts of
          // documents the lake teardown destroys globally, including those quoted by findings that
          // belong to a DIFFERENT lake sharing the file.
          dataLakeFindings: expect.anything(),
          // And this lake's curator corpus-action trail (#3046), reached through `?.` for the same
          // reason once more: an unwired repo here would leave the trail behind every purge with no
          // symptom, since the sweep call itself is a silent no-op on a missing port.
          dataLakeCorpusActions: expect.anything(),
          lakeSkippedFiles: expect.anything(),
        }),
        logger,
      })
    );
  });

  it("wires the object store, so a purge deletes each file's stored bytes and not just its rows", async () => {
    h.cleanup.mockResolvedValue(undefined);
    await dispatch(makeEvent(payload), {} as never, logger);
    expect(h.getFilesStorage).toHaveBeenCalled();
    expect(h.cleanup).toHaveBeenCalledWith(
      expect.anything(),
      'lake1',
      expect.objectContaining({ storage: expect.anything() })
    );
  });

  // Only self-host OpenSearch needs this port wired (see ports.ts) - Atlas's vector index lives
  // on the FabFileChunk collection itself, so the chunk sweep already removes it there.
  it('passes retrievalIndex: undefined when self-host OpenSearch is off', async () => {
    h.selfHostOpenSearchEnabled.mockReturnValue(false);
    h.cleanup.mockResolvedValue(undefined);
    await dispatch(makeEvent(payload), {} as never, logger);
    expect(h.openSearchRetrievalIndex).not.toHaveBeenCalled();
    expect(h.cleanup).toHaveBeenCalledWith(
      expect.anything(),
      'lake1',
      expect.objectContaining({ retrievalIndex: undefined })
    );
  });

  it('wires a real retrievalIndex when self-host OpenSearch is on', async () => {
    h.selfHostOpenSearchEnabled.mockReturnValue(true);
    h.cleanup.mockResolvedValue(undefined);
    await dispatch(makeEvent(payload), {} as never, logger);
    expect(h.openSearchRetrievalIndex).toHaveBeenCalled();
    expect(h.cleanup).toHaveBeenCalledWith(
      expect.anything(),
      'lake1',
      expect.objectContaining({ retrievalIndex: expect.objectContaining({ removeForDataLake: expect.anything() }) })
    );
  });

  it('wires the Drive release port, so a purge frees the folder claim it was holding', async () => {
    // Unwired, the connection row outlives its lake and its globally-unique driveFolderId can never
    // be claimed again by anyone - there is no surface left that can reach the row to release it.
    h.cleanup.mockResolvedValue(undefined);
    h.releaseDriveConnectionForLake.mockResolvedValue(true);
    await dispatch(makeEvent(payload), {} as never, logger);
    const port = h.cleanup.mock.calls[0][2].releaseDriveConnection;
    await port({ dataLakeId: 'lake1' });
    expect(h.releaseDriveConnectionForLake).toHaveBeenCalledWith('lake1');
    // The claim "that folder is free again" is only checkable after the fact if it is logged.
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('folder claim'), { dataLakeId: 'lake1' });
  });

  it('stays quiet when the purged lake had no Drive connection', async () => {
    h.cleanup.mockResolvedValue(undefined);
    h.releaseDriveConnectionForLake.mockResolvedValue(false);
    await dispatch(makeEvent(payload), {} as never, logger);
    await h.cleanup.mock.calls[0][2].releaseDriveConnection({ dataLakeId: 'lake1' });
    expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('folder claim'), expect.anything());
  });

  it('wires the GitHub release port, so a purge frees the repository claim it was holding', async () => {
    // Same reason as the Drive port above: unwired, the row outlives its lake and its globally
    // unique repositoryId can never be reached to release again.
    h.cleanup.mockResolvedValue(undefined);
    h.releaseGitHubLakeConnectionForLake.mockResolvedValue({ installationRetained: false });
    await dispatch(makeEvent(payload), {} as never, logger);
    const port = h.cleanup.mock.calls[0][2].releaseGitHubConnection;
    await port({ dataLakeId: 'lake1' });
    expect(h.releaseGitHubLakeConnectionForLake).toHaveBeenCalledWith('lake1');
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining('repository claim'),
      expect.objectContaining({ dataLakeId: 'lake1', installationRetained: false })
    );
  });

  it('stays quiet when the purged lake had no GitHub connection', async () => {
    h.cleanup.mockResolvedValue(undefined);
    h.releaseGitHubLakeConnectionForLake.mockResolvedValue(null);
    await dispatch(makeEvent(payload), {} as never, logger);
    await h.cleanup.mock.calls[0][2].releaseGitHubConnection({ dataLakeId: 'lake1' });
    expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('repository claim'), expect.anything());
  });

  it('shreds the lake memory profile and raises the purge fence, in that order', async () => {
    // Two halves of one erase. The shred destroys the DEK; the fence is what stops an extraction
    // ALREADY in flight from re-appending facts under a fresh key. `exists: false` is not enough on
    // its own here: the lake record survives until the last step of the sweep, several unbounded
    // chunked deletes later, so without the stamp the run keeps writing for that whole window.
    h.cleanup.mockResolvedValue(undefined);
    h.shredPrincipalMemory.mockResolvedValue(3);
    h.stampLakeMemoryPurge.mockResolvedValue(undefined);
    await dispatch(makeEvent(payload), {} as never, logger);

    await h.cleanup.mock.calls[0][2].shredMemory({ datalakeTag: 'datalake:acme', ownerUserId: 'owner1' });

    expect(h.shredPrincipalMemory).toHaveBeenCalled();
    // The fence lives on the lake DOCUMENT, so it is keyed by `_id` - and the port is only handed
    // the tag, which makes passing the wrong identifier the easy mistake to make here.
    expect(h.stampLakeMemoryPurge).toHaveBeenCalledWith('lake1', expect.any(Date));
    expect(h.shredPrincipalMemory.mock.invocationCallOrder[0]).toBeLessThan(
      h.stampLakeMemoryPurge.mock.invocationCallOrder[0]
    );
  });

  it('does not fail the sweep when the fence stamp itself fails', async () => {
    // Ordered shred-first on purpose: by the time the stamp runs the irreversible half has already
    // succeeded, so rethrowing here would DLQ a purge that really did destroy the profile.
    h.cleanup.mockResolvedValue(undefined);
    h.shredPrincipalMemory.mockResolvedValue(3);
    h.stampLakeMemoryPurge.mockRejectedValue(new Error('mongo down'));
    await dispatch(makeEvent(payload), {} as never, logger);

    await expect(
      h.cleanup.mock.calls[0][2].shredMemory({ datalakeTag: 'datalake:acme', ownerUserId: 'owner1' })
    ).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('could not raise the purge fence'),
      expect.objectContaining({ dataLakeId: 'lake1' })
    );
    // Still logged as shredded, because it WAS shredded - that log is the retention artifact.
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('crypto-shredded'), expect.anything());
  });

  it('releases an accepted purge its own guard refused, and says so at ERROR (#1744)', async () => {
    h.releasePurgingToDeleted.mockResolvedValueOnce(true);
    // Was a silent WARN, which is precisely how an accepted, irreversible purge could vanish with no
    // user-visible trace. The release puts the lake back in the deleted list where its owner can
    // see it and retry, so the purge either completes or comes back - never neither.
    h.cleanup.mockRejectedValue(new BadRequestError('must be soft-deleted'));
    await expect(dispatch(makeEvent(payload), {} as never, logger)).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('releasing the accepted purge'),
      expect.objectContaining({ dataLakeId: 'lake1', purgeClaimId: 'claim-a' })
    );
    expect(h.releasePurgingToDeleted).toHaveBeenCalledWith('lake1', 'claim-a');
  });

  it('rejects dispatch when the release itself fails, so SQS retries rather than stranding the lake purging', async () => {
    h.cleanup.mockRejectedValue(new BadRequestError('must be soft-deleted'));
    h.releasePurgingToDeleted.mockRejectedValueOnce(new Error('mongo down'));
    await expect(dispatch(makeEvent(payload), {} as never, logger)).rejects.toThrow('mongo down');
  });

  it('releases a legacy message with no claim id anonymously', async () => {
    h.cleanup.mockRejectedValue(new BadRequestError('must be soft-deleted'));
    await expect(dispatch(makeEvent(legacyPayload), {} as never, logger)).resolves.toBeUndefined();
    expect(h.releasePurgingToDeleted).toHaveBeenCalledWith('lake1', undefined);
  });

  it('does NOT release on an unexpected error, since that sweep may be half-done', async () => {
    // The release advertises the lake as restorable. Only a guard failure is known to have
    // destroyed nothing; a DB/network failure can land mid-sweep, so that path retries to the DLQ
    // and is recovered by admin replay instead.
    h.cleanup.mockRejectedValue(new Error('mongo down'));
    await expect(dispatch(makeEvent(payload), {} as never, logger)).rejects.toThrow('mongo down');
    expect(h.releasePurgingToDeleted).not.toHaveBeenCalled();
  });

  it('rethrows an unexpected error so SQS retries then DLQs', async () => {
    h.cleanup.mockRejectedValue(new Error('mongo down'));
    await expect(dispatch(makeEvent(payload), {} as never, logger)).rejects.toThrow('mongo down');
  });

  it('swallows a malformed message (bad shape) instead of retrying it to the DLQ', async () => {
    // Parse happens inside the try, so a permanently-invalid payload is swallowed, not rethrown.
    await expect(dispatch(makeEvent({ actor: { userId: 'u1' } }), {} as never, logger)).resolves.toBeUndefined();
    expect(h.cleanup).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
    // Parsing the lake id is what failed, so there is no purge to release.
    expect(h.releasePurgingToDeleted).not.toHaveBeenCalled();
  });

  it('retains a started current-generation authorization failure for DLQ recovery', async () => {
    h.cleanup.mockRejectedValueOnce(new BadRequestError('permission changed'));
    h.releasePurgingToDeleted.mockResolvedValueOnce(false);
    h.findById.mockResolvedValueOnce({ purgeClaimId: 'claim-a', purgeStartedAt: new Date() });
    await expect(dispatch(makeEvent(payload), {} as never, logger)).rejects.toThrow('permission changed');
  });

  it.each([payload, legacyPayload])('wires the production claim and bounded deletion adapters', async input => {
    h.cleanup.mockResolvedValueOnce(undefined);
    await dispatch(makeEvent(input), {} as never, logger);
    const options = h.cleanup.mock.calls[0][2];
    expect(options.purgeClaimId).toBe('purgeClaimId' in input ? input.purgeClaimId : undefined);
    await options.beginPurge();
    expect(h.beginPurgeExecution).toHaveBeenCalledWith(
      'lake1',
      'purgeClaimId' in input ? input.purgeClaimId : undefined
    );
    await options.deleteFileAndChunks('f1');
    expect(h.hardDeleteWithChunks).toHaveBeenCalledWith('f1');
  });

  it.each([{ purgeClaimId: 'claim-b', purgeStartedAt: new Date() }, { purgeClaimId: 'claim-a' }])(
    'acknowledges a refused non-started or different generation',
    async lake => {
      h.cleanup.mockRejectedValueOnce(new BadRequestError('refused'));
      h.releasePurgingToDeleted.mockResolvedValueOnce(false);
      h.findById.mockResolvedValueOnce(lake);
      await expect(dispatch(makeEvent(payload), {} as never, logger)).resolves.toBeUndefined();
      expect(logger.warn).toHaveBeenCalled();
    }
  );

  it('does not reread the lake after successfully releasing an unstarted generation', async () => {
    h.cleanup.mockRejectedValueOnce(new BadRequestError('refused'));
    h.releasePurgingToDeleted.mockResolvedValueOnce(true);
    await expect(dispatch(makeEvent(payload), {} as never, logger)).resolves.toBeUndefined();
    expect(h.findById).not.toHaveBeenCalled();
  });
});
