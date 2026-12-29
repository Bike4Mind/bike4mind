import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import type { Response } from 'express';
import { createStateToken } from '../../../auth/jwtStateStore';
import { NONCE_SLOT } from '../../../auth/oauthFlowCookie';
import { Logger } from '@bike4mind/observability';
import { ForbiddenError } from '../../../utils/errors';
import { GRANT_EXPIRED_MESSAGE } from './githubLakeAuthGrant';

const h = vi.hoisted(() => ({
  claimTryAcquire: vi.fn(async (): Promise<{ acquired: boolean; holder?: unknown }> => ({ acquired: true })),
  claimRelease: vi.fn(async () => true),
  claimFindByLakeId: vi.fn(),
  exchangeInstallerCode: vi.fn(),
  listInstallerVisibleRepositories: vi.fn(),
  getTokenUser: vi.fn(async () => ({ id: 555, login: 'octo' })),
  listUserInstallations: vi.fn(),
  revokeInstallerToken: vi.fn(),
  getInstallation: vi.fn(),
  deleteInstallation: vi.fn(),
  getGitHubLakeAppConfig: vi.fn(),
  verifyOrgPermission: vi.fn(),
  dlFindById: vi.fn(),
  dlRenameIfPlaceholder: vi.fn(),
  grantsListByLake: vi.fn(),
  orgFindIdsWithAdminRights: vi.fn(),
  recordLakeConfigChange: vi.fn(),
  ghConnFindByDataLakeIdAny: vi.fn(),
  ghConnFindByInstallationId: vi.fn(),
  ghConnFindById: vi.fn(),
  ghConnFindByRepositoryIds: vi.fn(),
  ghConnCreate: vi.fn(),
  ghConnRelease: vi.fn(),
  ghConnSetEnabledForLake: vi.fn(),
  ghConnRecordLastError: vi.fn(),
  ghConnDisableIfNoLiveSyncClaim: vi.fn(),
  ghConnMarkDisconnecting: vi.fn(),
  ghConnCancelDisconnect: vi.fn(),
  ghConnTouchDisconnect: vi.fn(),
  fabFilesFindByGitHubConnectionIdInDataLake: vi.fn(),
  purgeConnectionIngestedFiles: vi.fn(),
  deleteSkipsForSource: vi.fn(async () => 0),
  driveConnFindByDataLakeIdAny: vi.fn(),
  driveConnFindById: vi.fn(),
  sendToQueue: vi.fn(),
  requireGitHubLakeFlowNonce: vi.fn(),
  storeGitHubLakeAuthGrant: vi.fn(),
  readGitHubLakeUserToken: vi.fn(),
  consumeGitHubLakeAuthGrant: vi.fn(),
}));

vi.mock('./lakeAppClient', async importOriginal => {
  const actual = await importOriginal<typeof import('./lakeAppClient')>();
  return {
    ...actual,
    exchangeInstallerCode: h.exchangeInstallerCode,
    listInstallerVisibleRepositories: h.listInstallerVisibleRepositories,
    getTokenUser: h.getTokenUser,
    listUserInstallations: h.listUserInstallations,
    revokeInstallerToken: h.revokeInstallerToken,
    getInstallation: h.getInstallation,
    deleteInstallation: h.deleteInstallation,
    getGitHubLakeAppConfig: h.getGitHubLakeAppConfig,
  };
});
// The grant store has its own dedicated unit tests (githubLakeAuthGrant.test.ts).
vi.mock('./githubLakeAuthGrant', async importOriginal => {
  const actual = await importOriginal<typeof import('./githubLakeAuthGrant')>();
  return {
    ...actual,
    requireGitHubLakeFlowNonce: h.requireGitHubLakeFlowNonce,
    storeGitHubLakeAuthGrant: h.storeGitHubLakeAuthGrant,
    readGitHubLakeUserToken: h.readGitHubLakeUserToken,
    consumeGitHubLakeAuthGrant: h.consumeGitHubLakeAuthGrant,
  };
});
vi.mock('../../../utils/orgAccess', () => ({ verifyOrgPermission: h.verifyOrgPermission }));
vi.mock('../../../utils/sqs', () => ({ sendToQueue: h.sendToQueue }));
// apps/client/vitest.setup.ts mocks sst globally; this package does not. utils/config reads its
// secrets from Resource at import, and the connect/disconnect paths read the two queue urls.
vi.mock('sst', () => ({
  Resource: new Proxy(
    {
      githubLakeIngestQueue: { url: 'https://sqs.test/githubLakeIngestQueue' },
      githubLakeRevokeQueue: { url: 'https://sqs.test/githubLakeRevokeQueue' },
    } as Record<string, unknown>,
    { get: (target, key: string) => target[key] ?? { value: `test-${key}` } }
  ),
}));
vi.mock('@bike4mind/services', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/services')>();
  return { dataLakeService: { ...actual.dataLakeService, recordLakeConfigChange: h.recordLakeConfigChange } };
});
// The sweep itself is covered by purgeDataLakeConnectionFiles's unit tests and the GitHub ingest e2e.
vi.mock('../../../dataLakes/purgeConnectionIngestedFiles', () => ({
  purgeConnectionIngestedFiles: h.purgeConnectionIngestedFiles,
}));
vi.mock('@bike4mind/database', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/database')>();
  return {
    ...actual,
    dataLakeRepository: {
      ...actual.dataLakeRepository,
      findById: h.dlFindById,
      renameIfPlaceholderAndClearPending: h.dlRenameIfPlaceholder,
    },
    dataLakeAccessGrantRepository: { ...actual.dataLakeAccessGrantRepository, listByLake: h.grantsListByLake },
    organizationRepository: {
      ...actual.organizationRepository,
      findIdsWithAdminRights: h.orgFindIdsWithAdminRights,
    },
    lakeConnectorClaimRepository: {
      ...actual.lakeConnectorClaimRepository,
      tryAcquire: h.claimTryAcquire,
      releaseByConnectionId: h.claimRelease,
      findByLakeId: h.claimFindByLakeId,
    },
    orgGitHubLakeConnectionRepository: {
      ...actual.orgGitHubLakeConnectionRepository,
      findByDataLakeIdAny: h.ghConnFindByDataLakeIdAny,
      findByInstallationId: h.ghConnFindByInstallationId,
      findByRepositoryIds: h.ghConnFindByRepositoryIds,
      findById: h.ghConnFindById,
      create: h.ghConnCreate,
      release: h.ghConnRelease,
      setEnabledForLake: h.ghConnSetEnabledForLake,
      recordLastError: h.ghConnRecordLastError,
      disableIfNoLiveSyncClaim: h.ghConnDisableIfNoLiveSyncClaim,
      markDisconnecting: h.ghConnMarkDisconnecting,
      cancelDisconnect: h.ghConnCancelDisconnect,
      touchDisconnect: h.ghConnTouchDisconnect,
    },
    fabFileRepository: {
      ...actual.fabFileRepository,
      findByGitHubConnectionIdInDataLake: h.fabFilesFindByGitHubConnectionIdInDataLake,
    },
    lakeSkippedFileRepository: { ...actual.lakeSkippedFileRepository, deleteForSource: h.deleteSkipsForSource },
    orgGoogleDriveConnectionRepository: {
      ...actual.orgGoogleDriveConnectionRepository,
      findById: h.driveConnFindById,
      findByDataLakeIdAny: h.driveConnFindByDataLakeIdAny,
    },
  };
});

import {
  resolveConnectableLake,
  authorizeGitHubLakeConnection,
  completeGitHubLakeConnection,
  listGitHubLakeRepositoryChoices,
  verifyGitHubLakeState,
  buildGitHubLakeAuthorizeUrl,
  releaseGitHubLakeConnection,
  releaseGitHubLakeConnectionForLake,
  requestGitHubLakeDisconnect,
  revokeGitHubLakeConnection,
  disableGitHubConnectionForLake,
  enableGitHubConnectionForLake,
  toGitHubLakeConnectionResponse,
  GITHUB_LAKE_STATE_OPTIONS,
  REVOKE_PURGE_SLICE_SIZE,
  requireGitHubLakeAppConfig,
} from './githubLakeConnection';
import { CLAIM_GRACE_MS } from '../../../dataLakes/assertLakeConnectorFree';
import type {
  GitHubLakeAppConfig,
  GitHubLakeInstallation,
  GitHubLakeRepository,
  GitHubLakeUserInstallation,
} from './lakeAppClient';
import {
  GITHUB_DISCONNECT_STALL_MS,
  GITHUB_LAKE_PLACEHOLDER_NAME,
  type IOrgGitHubLakeConnectionDocument,
} from '@bike4mind/common';

const loggerMock = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), log: vi.fn() };
const logger = loggerMock as never;
const USER = { id: 'user-1', isAdmin: false };
const ORG_A_OWNER = { kind: 'organization', organizationId: 'orgA' } as const;
const PERSONAL_OWNER = { kind: 'user', userId: USER.id } as const;
const CONFIG: GitHubLakeAppConfig = {
  appId: 'app-1',
  slug: 'test-lake-app',
  privateKey: 'key',
  clientId: 'client-1',
  clientSecret: 'secret-1',
};

const ACTIVE_LAKE = { id: 'lake1', organizationId: 'orgA', status: 'active', origin: 'connector-fed', name: 'Lake 1' };
const PERSONAL_LAKE = { ...ACTIVE_LAKE, organizationId: undefined, createdByUserId: USER.id };

const INSTALLATION: GitHubLakeInstallation = {
  id: 42,
  accountLogin: 'acme',
  accountId: 9001,
  repositorySelection: 'selected',
  permissions: { contents: 'read', metadata: 'read' },
};

const REPO: GitHubLakeRepository = { id: 100, fullName: 'acme/one', defaultBranch: 'main', private: true };

const USER_INSTALLATION: GitHubLakeUserInstallation = {
  id: 42,
  accountLogin: 'acme',
  accountId: 9001,
  accountType: 'Organization',
  settingsUrl: 'https://github.com/organizations/acme/settings/installations/42',
  repositorySelection: 'selected',
  permissions: { contents: 'read', metadata: 'read' },
};

const CONNECTION = {
  id: 'conn1',
  organizationId: 'orgA',
  installationId: 42,
} as unknown as IOrgGitHubLakeConnectionDocument;

const PERSONAL_CONN = {
  id: 'conn1',
  connectedBy: USER.id,
  installationId: 42,
} as unknown as IOrgGitHubLakeConnectionDocument;

describe('toGitHubLakeConnectionResponse', () => {
  const connectedAt = new Date('2026-01-01');
  const base = {
    id: 'conn1',
    accountLogin: 'acme',
    repositoryId: 100,
    repositoryFullName: 'acme/one',
    connectedBy: 'user-1',
    connectedAt,
  };

  beforeEach(() => {
    h.getGitHubLakeAppConfig.mockReturnValue(CONFIG);
    h.ghConnFindByInstallationId.mockResolvedValue([{ id: base.id }]);
  });

  it('exposes sync state and the file count, never credentials or claim fields', async () => {
    const lastSyncedAt = new Date('2026-02-01');
    const conn = {
      ...base,
      installationId: 42,
      enabled: false,
      status: 'error',
      lastError: 'Repository access was removed',
      defaultBranch: 'main',
      lastSyncedAt,
      lastSyncedCommitSha: 'sha-1',
      treeCandidateCount: 7,
      treeSkippedCount: 2,
      syncClaimedAt: new Date(),
      ingestClaimToken: 'token-1',
    } as unknown as IOrgGitHubLakeConnectionDocument;

    expect(await toGitHubLakeConnectionResponse(conn, 5)).toEqual({
      ...base,
      enabled: false,
      status: 'error',
      lastError: 'Repository access was removed',
      defaultBranch: 'main',
      lastSyncedAt,
      lastSyncedCommitSha: 'sha-1',
      candidateCount: 7,
      skippedCount: 2,
      syncStale: false,
      fileCount: 5,
      isLastInstallationBinding: true,
      disconnecting: false,
      disconnectStalled: false,
      fixAccessUrl: `https://github.com/apps/${CONFIG.slug}/installations/new`,
    });
  });

  it('counts other bindings globally, including disabled or disconnecting lakes', async () => {
    h.ghConnFindByInstallationId.mockResolvedValue([
      { id: base.id },
      { id: 'other', organizationId: 'another-org', enabled: false, disconnectRequestedAt: new Date() },
    ]);
    const conn = { ...base, installationId: 42 } as unknown as IOrgGitHubLakeConnectionDocument;
    expect(await toGitHubLakeConnectionResponse(conn, 0)).toMatchObject({ isLastInstallationBinding: false });
    expect(h.ghConnFindByInstallationId).toHaveBeenCalledWith(42);
  });

  it('targets the fix link at the account, so a non-owner is not sent to the settings page GitHub 404s', async () => {
    const conn = { ...base, accountId: 9001 } as unknown as IOrgGitHubLakeConnectionDocument;
    expect((await toGitHubLakeConnectionResponse(conn, 0)).fixAccessUrl).toBe(
      `https://github.com/apps/${CONFIG.slug}/installations/new/permissions?target_id=9001`
    );
  });

  it('falls back to the untargeted install page for a row written before accountId was recorded', async () => {
    const conn = base as unknown as IOrgGitHubLakeConnectionDocument;
    expect((await toGitHubLakeConnectionResponse(conn, 0)).fixAccessUrl).toBe(
      `https://github.com/apps/${CONFIG.slug}/installations/new`
    );
  });

  it('reports no fix link at all when the data-lake App is unconfigured on this deployment', async () => {
    h.getGitHubLakeAppConfig.mockReturnValue(null);
    const conn = { ...base, accountId: 9001 } as unknown as IOrgGitHubLakeConnectionDocument;
    expect((await toGitHubLakeConnectionResponse(conn, 0)).fixAccessUrl).toBeNull();
  });

  it('carries access_lost through to the client rather than flattening it to a generic error', async () => {
    const conn = { ...base, status: 'access_lost' } as unknown as IOrgGitHubLakeConnectionDocument;
    expect(await toGitHubLakeConnectionResponse(conn, 0)).toMatchObject({ status: 'access_lost' });
  });

  it('fills the model defaults for a row that predates them', async () => {
    const conn = base as unknown as IOrgGitHubLakeConnectionDocument;
    expect(await toGitHubLakeConnectionResponse(conn, 0)).toMatchObject({
      enabled: true,
      status: 'connected',
      lastError: null,
      defaultBranch: null,
      lastSyncedAt: null,
      lastSyncedCommitSha: null,
      candidateCount: null,
      skippedCount: null,
      syncStale: false,
      disconnecting: false,
      disconnectStalled: false,
    });
  });

  it('reads disconnecting true but not stalled right after the stamp', async () => {
    const conn = { ...base, disconnectRequestedAt: new Date() } as unknown as IOrgGitHubLakeConnectionDocument;
    expect(await toGitHubLakeConnectionResponse(conn, 0)).toMatchObject({
      disconnecting: true,
      disconnectStalled: false,
    });
  });

  it('reads disconnectStalled once the stamp is older than GITHUB_DISCONNECT_STALL_MS', async () => {
    const conn = {
      ...base,
      disconnectRequestedAt: new Date(Date.now() - GITHUB_DISCONNECT_STALL_MS - 1000),
    } as unknown as IOrgGitHubLakeConnectionDocument;
    expect(await toGitHubLakeConnectionResponse(conn, 0)).toMatchObject({
      disconnecting: true,
      disconnectStalled: true,
    });
  });

  // @bike4mind/database is mocked above with importOriginal and only overrides specific repository
  // methods, so isGitHubLakeSyncClaimLive itself is the real implementation here.
  it('marks a syncing row syncStale once its claim is older than the 20-minute window', async () => {
    const conn = {
      ...base,
      status: 'syncing',
      syncClaimedAt: new Date(Date.now() - 21 * 60 * 1000),
      activeIngestBatchId: null,
    } as unknown as IOrgGitHubLakeConnectionDocument;
    expect(await toGitHubLakeConnectionResponse(conn, 0)).toMatchObject({ syncStale: true });
  });

  it('does not mark a syncing row syncStale while its claim is fresh', async () => {
    const conn = {
      ...base,
      status: 'syncing',
      syncClaimedAt: new Date(Date.now() - 60 * 1000),
      activeIngestBatchId: null,
    } as unknown as IOrgGitHubLakeConnectionDocument;
    expect(await toGitHubLakeConnectionResponse(conn, 0)).toMatchObject({ syncStale: false });
  });

  it('never reads a connected row as syncStale, regardless of an old syncClaimedAt', async () => {
    const conn = {
      ...base,
      status: 'connected',
      syncClaimedAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
    } as unknown as IOrgGitHubLakeConnectionDocument;
    expect(await toGitHubLakeConnectionResponse(conn, 0)).toMatchObject({ syncStale: false });
  });
});

describe('resolveConnectableLake', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.dlFindById.mockResolvedValue(ACTIVE_LAKE);
    h.verifyOrgPermission.mockResolvedValue({ id: 'orgA' });
    h.ghConnFindByDataLakeIdAny.mockResolvedValue(null);
    h.driveConnFindByDataLakeIdAny.mockResolvedValue(null);
    h.claimFindByLakeId.mockResolvedValue(null);
  });

  it('404s a missing lake', async () => {
    h.dlFindById.mockResolvedValue(null);
    await expect(resolveConnectableLake(USER, 'lake1')).rejects.toThrow(/not found/i);
    expect(h.verifyOrgPermission).not.toHaveBeenCalled();
  });

  it('admits the creator of a personal (org-less) lake without an org check', async () => {
    h.dlFindById.mockResolvedValue(PERSONAL_LAKE);
    await expect(resolveConnectableLake(USER, 'lake1')).resolves.toEqual({
      lakeId: 'lake1',
      owner: PERSONAL_OWNER,
      curated: false,
      pendingGitHub: false,
    });
    expect(h.verifyOrgPermission).not.toHaveBeenCalled();
  });

  it('404s a personal lake for anyone but its creator, even a platform admin', async () => {
    h.dlFindById.mockResolvedValue(PERSONAL_LAKE);
    await expect(resolveConnectableLake({ id: 'user-2', isAdmin: true }, 'lake1')).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(h.verifyOrgPermission).not.toHaveBeenCalled();
    expect(h.ghConnFindByDataLakeIdAny).not.toHaveBeenCalled();
  });

  it('verifies org access before checking the lake status', async () => {
    // If the status check ran first it would throw the 'archived' status message instead - this
    // proves verifyOrgPermission is the very first gate.
    h.dlFindById.mockResolvedValue({ ...ACTIVE_LAKE, status: 'archived' });
    h.verifyOrgPermission.mockRejectedValue(new Error('Organization not found'));
    await expect(resolveConnectableLake(USER, 'lake1')).rejects.toThrow('Organization not found');
    expect(h.ghConnFindByDataLakeIdAny).not.toHaveBeenCalled();
  });

  it('400s a non-ingestable lake status', async () => {
    h.dlFindById.mockResolvedValue({ ...ACTIVE_LAKE, status: 'archived' });
    await expect(resolveConnectableLake(USER, 'lake1')).rejects.toThrow(/'archived' status/i);
  });

  it('400s a curated-origin lake', async () => {
    h.dlFindById.mockResolvedValue({ ...ACTIVE_LAKE, origin: 'curated' });
    await expect(resolveConnectableLake(USER, 'lake1')).rejects.toThrow(/curated/i);
  });

  it('lets a curated lake through with allowCurated, flagged so the caller can switch it', async () => {
    h.dlFindById.mockResolvedValue({ ...ACTIVE_LAKE, origin: 'curated' });
    await expect(resolveConnectableLake(USER, 'lake1', { allowCurated: true })).resolves.toEqual({
      lakeId: 'lake1',
      owner: ORG_A_OWNER,
      curated: true,
      pendingGitHub: false,
    });
  });

  it('still refuses a curated lake that another connector holds, with allowCurated', async () => {
    h.dlFindById.mockResolvedValue({ ...ACTIVE_LAKE, origin: 'curated' });
    h.claimFindByLakeId.mockResolvedValue({ kind: 'googleDrive', connectionId: 'd1', claimedAt: new Date() });
    await expect(resolveConnectableLake(USER, 'lake1', { allowCurated: true })).rejects.toThrow(
      /already connected to a Google Drive/i
    );
  });

  it('still refuses a non-ingestable curated lake, with allowCurated', async () => {
    h.dlFindById.mockResolvedValue({ ...ACTIVE_LAKE, origin: 'curated', status: 'archived' });
    await expect(resolveConnectableLake(USER, 'lake1', { allowCurated: true })).rejects.toThrow(/'archived' status/i);
  });

  it('409s when a GitHub connection already feeds the lake', async () => {
    h.ghConnFindByDataLakeIdAny.mockResolvedValue({ id: 'existing-gh' });
    await expect(resolveConnectableLake(USER, 'lake1')).rejects.toThrow(/already connected to a GitHub/i);
  });

  it('409s when a Google Drive connection already feeds the lake', async () => {
    h.driveConnFindByDataLakeIdAny.mockResolvedValue({ id: 'existing-drive' });
    await expect(resolveConnectableLake(USER, 'lake1')).rejects.toThrow(/already connected to a Google Drive/i);
  });

  it('409s before the GitHub round-trip when a live Drive claim holds the lake (no row yet)', async () => {
    h.claimFindByLakeId.mockResolvedValue({ kind: 'googleDrive', connectionId: 'd1', claimedAt: new Date() });
    await expect(resolveConnectableLake(USER, 'lake1')).rejects.toThrow(/already connected to a Google Drive/i);
  });

  it('ignores a stale claim (past the grace window, connection row gone)', async () => {
    h.claimFindByLakeId.mockResolvedValue({
      kind: 'googleDrive',
      connectionId: 'd1',
      claimedAt: new Date(Date.now() - CLAIM_GRACE_MS - 1000),
    });
    h.driveConnFindById.mockResolvedValue(null);
    await expect(resolveConnectableLake(USER, 'lake1')).resolves.toEqual({
      lakeId: 'lake1',
      owner: ORG_A_OWNER,
      curated: false,
      pendingGitHub: false,
    });
  });

  it('resolves the lake and org id on a clean connectable lake', async () => {
    await expect(resolveConnectableLake(USER, 'lake1')).resolves.toEqual({
      lakeId: 'lake1',
      owner: ORG_A_OWNER,
      curated: false,
      pendingGitHub: false,
    });
  });
});

// Default behavior shared by every describe below that reaches readGitHubLakeUserToken /
// requireGitHubLakeFlowNonce through the mocked './githubLakeAuthGrant' module.
function mockLiveGrant(userToken = 'user-token') {
  h.requireGitHubLakeFlowNonce.mockImplementation((nh: string | null) => {
    if (!nh) throw new ForbiddenError('Your GitHub authorization expired. Connect GitHub again.');
    return nh;
  });
  h.readGitHubLakeUserToken.mockResolvedValue(userToken);
}

describe('authorizeGitHubLakeConnection', () => {
  const NONCE_HASH = 'nonce-hash-a';
  const validState = (dataLakeId = 'lake1') =>
    createStateToken(GITHUB_LAKE_STATE_OPTIONS, { userId: USER.id, dataLakeId }, NONCE_HASH);
  const params = (overrides: Partial<Parameters<typeof authorizeGitHubLakeConnection>[0]> = {}) => ({
    config: CONFIG,
    user: USER,
    state: validState(),
    code: 'the-code',
    nonceHash: NONCE_HASH,
    ...overrides,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    h.dlFindById.mockResolvedValue(ACTIVE_LAKE);
    h.verifyOrgPermission.mockResolvedValue({ id: 'orgA' });
    h.ghConnFindByDataLakeIdAny.mockResolvedValue(null);
    h.driveConnFindByDataLakeIdAny.mockResolvedValue(null);
    h.exchangeInstallerCode.mockResolvedValue('user-token');
    h.storeGitHubLakeAuthGrant.mockResolvedValue(undefined);
    mockLiveGrant();
  });

  it('403s a bad/forged state token', async () => {
    await expect(authorizeGitHubLakeConnection(params({ state: 'garbage' }))).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(h.exchangeInstallerCode).not.toHaveBeenCalled();
  });

  it('403s when this browser has no nonce cookie for the flow', async () => {
    await expect(authorizeGitHubLakeConnection(params({ nonceHash: null }))).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(h.exchangeInstallerCode).not.toHaveBeenCalled();
  });

  it('fails a lake that cannot take a connection before exchanging the code', async () => {
    h.dlFindById.mockResolvedValue({ ...ACTIVE_LAKE, status: 'archived' });
    await expect(authorizeGitHubLakeConnection(params())).rejects.toThrow(/'archived' status/i);
    expect(h.exchangeInstallerCode).not.toHaveBeenCalled();
  });

  // allowCurated is the start route's alone: every later step must keep refusing a curated lake.
  it('refuses a curated lake, never exchanging the code', async () => {
    h.dlFindById.mockResolvedValue({ ...ACTIVE_LAKE, origin: 'curated' });
    await expect(authorizeGitHubLakeConnection(params())).rejects.toThrow(/curated/i);
    expect(h.exchangeInstallerCode).not.toHaveBeenCalled();
    expect(h.storeGitHubLakeAuthGrant).not.toHaveBeenCalled();
  });

  it('400s a failed code exchange and stores no grant', async () => {
    h.exchangeInstallerCode.mockRejectedValue(new Error('bad code'));
    await expect(authorizeGitHubLakeConnection(params())).rejects.toMatchObject({ statusCode: 400 });
    expect(h.storeGitHubLakeAuthGrant).not.toHaveBeenCalled();
  });

  it('logs a failed code exchange without the request body that carries the client secret', async () => {
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => undefined);
    const httpError = Object.assign(new Error('The client_id and/or client_secret passed are incorrect.'), {
      name: 'HttpError',
      status: 400,
      request: { body: { client_id: 'cid', client_secret: 'super-secret', code: 'the-code' } },
    });
    h.exchangeInstallerCode.mockRejectedValue(httpError);
    await expect(authorizeGitHubLakeConnection(params())).rejects.toThrow(/expired or was already used/i);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain('client_secret passed are incorrect');
    expect(logged).not.toContain('super-secret');
    expect(logged).not.toContain('the-code');
    warn.mockRestore();
  });

  it('stores the grant for this nonce, user, and lake on success and returns the lake id', async () => {
    await expect(authorizeGitHubLakeConnection(params())).resolves.toEqual({ dataLakeId: 'lake1' });
    expect(h.storeGitHubLakeAuthGrant).toHaveBeenCalledWith(CONFIG, {
      nonceHash: NONCE_HASH,
      userId: USER.id,
      dataLakeId: 'lake1',
      userToken: 'user-token',
    });
  });
});

describe('listGitHubLakeRepositoryChoices', () => {
  const NONCE_HASH = 'nonce-hash-a';
  const params = () => ({ config: CONFIG, user: USER, dataLakeId: 'lake1', nonceHash: NONCE_HASH });

  beforeEach(() => {
    vi.clearAllMocks();
    h.dlFindById.mockResolvedValue(ACTIVE_LAKE);
    h.verifyOrgPermission.mockResolvedValue({ id: 'orgA' });
    h.ghConnFindByDataLakeIdAny.mockResolvedValue(null);
    h.driveConnFindByDataLakeIdAny.mockResolvedValue(null);
    mockLiveGrant();
    h.listUserInstallations.mockResolvedValue([USER_INSTALLATION]);
    h.listInstallerVisibleRepositories.mockResolvedValue([REPO]);
    h.ghConnFindByRepositoryIds.mockResolvedValue([]);
    h.consumeGitHubLakeAuthGrant.mockResolvedValue(undefined);
  });

  it('403s when the flow holds no live grant', async () => {
    h.readGitHubLakeUserToken.mockRejectedValue(new ForbiddenError('expired'));
    await expect(listGitHubLakeRepositoryChoices(params())).rejects.toMatchObject({ statusCode: 403 });
  });

  // allowCurated is the start route's alone: the picker must keep refusing a curated lake.
  it('refuses a curated lake, never listing installations', async () => {
    h.dlFindById.mockResolvedValue({ ...ACTIVE_LAKE, origin: 'curated' });
    await expect(listGitHubLakeRepositoryChoices(params())).rejects.toThrow(/curated/i);
    expect(h.listUserInstallations).not.toHaveBeenCalled();
  });

  it('403s a GitHub 401 on the held user token (listUserInstallations) with the expired-grant message', async () => {
    h.listUserInstallations.mockRejectedValue(Object.assign(new Error('Bad credentials'), { status: 401 }));
    await expect(listGitHubLakeRepositoryChoices(params())).rejects.toMatchObject({
      statusCode: 403,
      message: GRANT_EXPIRED_MESSAGE,
    });
    expect(h.consumeGitHubLakeAuthGrant).toHaveBeenCalledWith(CONFIG, NONCE_HASH);
  });

  it('403s a GitHub 401 on the held user token (listInstallerVisibleRepositories) with the expired-grant message', async () => {
    h.listInstallerVisibleRepositories.mockRejectedValue(Object.assign(new Error('Bad credentials'), { status: 401 }));
    await expect(listGitHubLakeRepositoryChoices(params())).rejects.toMatchObject({
      statusCode: 403,
      message: GRANT_EXPIRED_MESSAGE,
    });
    expect(h.consumeGitHubLakeAuthGrant).toHaveBeenCalledWith(CONFIG, NONCE_HASH);
  });

  it('lists an installUrl bound to the same flow nonce', async () => {
    const result = await listGitHubLakeRepositoryChoices(params());
    expect(result.installUrl).toMatch(
      new RegExp(`^https://github\\.com/apps/${CONFIG.slug}/installations/new\\?state=`)
    );
  });

  it('gives each installation an addRepositoriesUrl targeted at its account and bound to the same flow', async () => {
    const result = await listGitHubLakeRepositoryChoices(params());
    const url = new URL(result.installations[0].addRepositoriesUrl);
    expect(`${url.origin}${url.pathname}`).toBe(`https://github.com/apps/${CONFIG.slug}/installations/new/permissions`);
    expect(url.searchParams.get('target_id')).toBe('9001');
    // Signed into the same flow as the install fallback, so its return reopens this lake's picker.
    expect(verifyGitHubLakeState(url.searchParams.get('state') ?? '', NONCE_HASH, USER.id)).toBe('lake1');
  });

  it('keeps the addRepositoriesUrl on a policy-violating installation too', async () => {
    h.listUserInstallations.mockResolvedValue([{ ...USER_INSTALLATION, repositorySelection: 'all' }]);
    const result = await listGitHubLakeRepositoryChoices(params());
    expect(new URL(result.installations[0].addRepositoriesUrl).searchParams.get('target_id')).toBe('9001');
  });

  it('falls back to the untargeted installUrl when the installation has no account id', async () => {
    h.listUserInstallations.mockResolvedValue([{ ...USER_INSTALLATION, accountId: null }]);
    const result = await listGitHubLakeRepositoryChoices(params());
    expect(result.installations[0].addRepositoriesUrl).toBe(result.installUrl);
  });

  it('lists a policy-violating installation with the violation and empty repositories, never listing its repos', async () => {
    h.listUserInstallations.mockResolvedValue([{ ...USER_INSTALLATION, repositorySelection: 'all' }]);
    const result = await listGitHubLakeRepositoryChoices(params());
    expect(result.installations).toEqual([
      expect.objectContaining({
        id: USER_INSTALLATION.id,
        violation: { code: 'all_repositories', message: expect.stringMatching(/only select repositories/i) },
        repositories: [],
      }),
    ]);
    expect(h.listInstallerVisibleRepositories).not.toHaveBeenCalled();
  });

  it('leaves an unbound repository boundTo null', async () => {
    const result = await listGitHubLakeRepositoryChoices(params());
    expect(result.installations[0].repositories[0]).toMatchObject({ id: REPO.id, boundTo: null });
  });

  it('names the lake for a repository already bound within the caller org', async () => {
    h.ghConnFindByRepositoryIds.mockResolvedValue([
      { repositoryId: REPO.id, organizationId: 'orgA', targetDataLakeId: 'lake-other' },
    ]);
    h.dlFindById.mockImplementation(async (id: string) =>
      id === 'lake-other' ? { id: 'lake-other', name: 'Other Lake' } : ACTIVE_LAKE
    );
    const result = await listGitHubLakeRepositoryChoices(params());
    expect(result.installations[0].repositories[0].boundTo).toEqual({ dataLakeName: 'Other Lake' });
  });

  it('hides the lake name for a repository bound in a different organization', async () => {
    h.ghConnFindByRepositoryIds.mockResolvedValue([
      { repositoryId: REPO.id, organizationId: 'orgB', targetDataLakeId: 'lake-foreign' },
    ]);
    const result = await listGitHubLakeRepositoryChoices(params());
    expect(result.installations[0].repositories[0].boundTo).toEqual({ dataLakeName: null });
    // Cross-org lake names are never fetched - the caller has no right to see them.
    expect(h.dlFindById).toHaveBeenCalledTimes(1);
  });
});

describe('listGitHubLakeRepositoryChoices on a personal lake', () => {
  const NONCE_HASH = 'nonce-hash-a';
  const params = () => ({ config: CONFIG, user: USER, dataLakeId: 'lake1', nonceHash: NONCE_HASH });

  beforeEach(() => {
    vi.clearAllMocks();
    h.dlFindById.mockImplementation(async (id: string) =>
      id === 'lake-other' ? { id: 'lake-other', name: 'Other Lake' } : PERSONAL_LAKE
    );
    h.ghConnFindByDataLakeIdAny.mockResolvedValue(null);
    h.driveConnFindByDataLakeIdAny.mockResolvedValue(null);
    h.claimFindByLakeId.mockResolvedValue(null);
    mockLiveGrant();
    h.listUserInstallations.mockResolvedValue([USER_INSTALLATION]);
    h.listInstallerVisibleRepositories.mockResolvedValue([REPO]);
  });

  const boundTo = async () =>
    (await listGitHubLakeRepositoryChoices(params())).installations[0].repositories[0].boundTo;

  it('names the lake of a repository bound to another personal lake of the same user', async () => {
    h.ghConnFindByRepositoryIds.mockResolvedValue([
      { repositoryId: REPO.id, connectedBy: USER.id, targetDataLakeId: 'lake-other' },
    ]);
    await expect(boundTo()).resolves.toEqual({ dataLakeName: 'Other Lake' });
  });

  it("hides the lake name of another user's personal binding", async () => {
    h.ghConnFindByRepositoryIds.mockResolvedValue([
      { repositoryId: REPO.id, connectedBy: 'user-2', targetDataLakeId: 'lake-foreign' },
    ]);
    await expect(boundTo()).resolves.toEqual({ dataLakeName: null });
    expect(h.dlFindById).toHaveBeenCalledTimes(1);
  });

  it('hides the lake name of an org binding', async () => {
    h.ghConnFindByRepositoryIds.mockResolvedValue([
      { repositoryId: REPO.id, organizationId: 'orgA', connectedBy: USER.id, targetDataLakeId: 'lake-org' },
    ]);
    await expect(boundTo()).resolves.toEqual({ dataLakeName: null });
    expect(h.dlFindById).toHaveBeenCalledTimes(1);
  });
});

describe('completeGitHubLakeConnection', () => {
  const NONCE_HASH = 'nonce-hash-a';
  const params = () => ({
    config: CONFIG,
    user: USER,
    dataLakeId: 'lake1',
    nonceHash: NONCE_HASH,
    installationId: 42,
    repositoryId: REPO.id,
    logger,
    assertAllowed: vi.fn(async () => {}),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    h.dlFindById.mockResolvedValue(ACTIVE_LAKE);
    h.verifyOrgPermission.mockResolvedValue({ id: 'orgA' });
    h.ghConnFindByDataLakeIdAny.mockResolvedValue(null);
    h.driveConnFindByDataLakeIdAny.mockResolvedValue(null);
    mockLiveGrant();
    h.listInstallerVisibleRepositories.mockResolvedValue([REPO]);
    h.getInstallation.mockResolvedValue(INSTALLATION);
    h.ghConnCreate.mockResolvedValue({ id: 'conn1', repositoryId: REPO.id, repositoryFullName: REPO.fullName });
    h.consumeGitHubLakeAuthGrant.mockResolvedValue(undefined);
    h.dlRenameIfPlaceholder.mockResolvedValue(null);
    h.recordLakeConfigChange.mockResolvedValue(undefined);
    h.grantsListByLake.mockResolvedValue([]);
    h.orgFindIdsWithAdminRights.mockResolvedValue([]);
  });

  it('creates the connection with the picked repo, installation account, and connecting user', async () => {
    const result = await completeGitHubLakeConnection(params());
    expect(h.ghConnCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'orgA',
        targetDataLakeId: 'lake1',
        installationId: 42,
        accountLogin: 'acme',
        accountId: 9001,
        repositoryId: REPO.id,
        repositoryFullName: REPO.fullName,
        connectedBy: USER.id,
        connectedByGitHubId: 555,
      })
    );
    expect(result).toEqual({ id: 'conn1', repositoryId: REPO.id, repositoryFullName: REPO.fullName });
  });

  it('omits organizationId when connecting a personal lake', async () => {
    h.dlFindById.mockResolvedValue(PERSONAL_LAKE);
    await completeGitHubLakeConnection(params());
    expect(h.ghConnCreate).toHaveBeenCalledTimes(1);
    const created = h.ghConnCreate.mock.calls[0][0];
    expect(created).not.toHaveProperty('organizationId');
    expect(created).toMatchObject({ targetDataLakeId: 'lake1', connectedBy: USER.id });
    expect(h.verifyOrgPermission).not.toHaveBeenCalled();
  });

  it('hands the authorized owner to assertAllowed and writes nothing when it refuses', async () => {
    const refusal = new ForbiddenError('plan required');
    const assertAllowed = vi.fn().mockRejectedValue(refusal);
    await expect(completeGitHubLakeConnection({ ...params(), assertAllowed })).rejects.toBe(refusal);
    expect(assertAllowed).toHaveBeenCalledWith({ kind: 'organization', organizationId: 'orgA' });
    expect(h.listInstallerVisibleRepositories).not.toHaveBeenCalled();
    expect(h.ghConnCreate).not.toHaveBeenCalled();
    expect(h.consumeGitHubLakeAuthGrant).not.toHaveBeenCalled();
  });

  it('does not run assertAllowed for a caller who fails lake authorization', async () => {
    h.verifyOrgPermission.mockRejectedValue(new ForbiddenError('no standing'));
    const assertAllowed = vi.fn();
    await expect(completeGitHubLakeConnection({ ...params(), assertAllowed })).rejects.toThrow();
    expect(assertAllowed).not.toHaveBeenCalled();
  });

  it('consumes the flow grant after a successful connect', async () => {
    await completeGitHubLakeConnection(params());
    expect(h.consumeGitHubLakeAuthGrant).toHaveBeenCalledWith(CONFIG, NONCE_HASH);
  });

  // allowCurated is the start route's alone: completion must keep refusing a curated lake.
  it('refuses a curated lake, creating no connection', async () => {
    h.dlFindById.mockResolvedValue({ ...ACTIVE_LAKE, origin: 'curated' });
    await expect(completeGitHubLakeConnection(params())).rejects.toThrow(/curated/i);
    expect(h.ghConnCreate).not.toHaveBeenCalled();
  });

  // Acceptance criterion: a caller cannot name a repository it was never shown - the server
  // re-verifies the pick against the flow's own user token, never trusting the browser's id.
  it('rejects a repositoryId not visible to the user token through that installation', async () => {
    h.listInstallerVisibleRepositories.mockResolvedValue([{ ...REPO, id: 999, fullName: 'acme/other' }]);
    await expect(completeGitHubLakeConnection(params())).rejects.toMatchObject({ statusCode: 403 });
    expect(h.ghConnCreate).not.toHaveBeenCalled();
    expect(h.consumeGitHubLakeAuthGrant).not.toHaveBeenCalled();
  });

  it('rejects when the installation is not visible to the user token at all (null)', async () => {
    h.listInstallerVisibleRepositories.mockResolvedValue(null);
    await expect(completeGitHubLakeConnection(params())).rejects.toMatchObject({ statusCode: 403 });
    expect(h.ghConnCreate).not.toHaveBeenCalled();
  });

  it('403s a GitHub 401 on the held user token (listInstallerVisibleRepositories) with the expired-grant message', async () => {
    h.listInstallerVisibleRepositories.mockRejectedValue(Object.assign(new Error('Bad credentials'), { status: 401 }));
    await expect(completeGitHubLakeConnection(params())).rejects.toMatchObject({
      statusCode: 403,
      message: GRANT_EXPIRED_MESSAGE,
    });
    expect(h.consumeGitHubLakeAuthGrant).toHaveBeenCalledWith(CONFIG, NONCE_HASH);
    expect(h.ghConnCreate).not.toHaveBeenCalled();
  });

  it('403s an expired or mismatched grant before listing any repositories', async () => {
    h.readGitHubLakeUserToken.mockRejectedValue(new ForbiddenError('Your GitHub authorization expired.'));
    await expect(completeGitHubLakeConnection(params())).rejects.toMatchObject({ statusCode: 403 });
    expect(h.listInstallerVisibleRepositories).not.toHaveBeenCalled();
    expect(h.ghConnCreate).not.toHaveBeenCalled();
  });

  it('400s a policy-violating installation (all repositories) before creating a connection', async () => {
    h.getInstallation.mockResolvedValue({ ...INSTALLATION, repositorySelection: 'all' });
    await expect(completeGitHubLakeConnection(params())).rejects.toMatchObject({ statusCode: 400 });
    await expect(completeGitHubLakeConnection(params())).rejects.toThrow(/only select repositories/i);
    expect(h.ghConnCreate).not.toHaveBeenCalled();
  });

  it('409s when create races another connect (duplicate key)', async () => {
    h.ghConnCreate.mockRejectedValue(Object.assign(new Error('E11000 duplicate key error'), { code: 11000 }));
    await expect(completeGitHubLakeConnection(params())).rejects.toMatchObject({ statusCode: 409 });
    const [{ connectionId }] = h.claimTryAcquire.mock.calls[0] as unknown as [{ connectionId: string }];
    expect(h.claimRelease).toHaveBeenCalledWith(connectionId);
  });

  it('takes the lake claim and writes the row under the claimed id', async () => {
    await completeGitHubLakeConnection(params());
    expect(h.claimTryAcquire).toHaveBeenCalledWith(expect.objectContaining({ lakeId: 'lake1', kind: 'github' }));
    const [{ connectionId }] = h.claimTryAcquire.mock.calls[0] as unknown as [{ connectionId: string }];
    const [created] = h.ghConnCreate.mock.calls[0] as [{ _id: { toString(): string } }];
    expect(created._id.toString()).toBe(connectionId);
  });

  it('refuses with 409 when a Drive connect holds the lake claim, and creates nothing', async () => {
    h.claimTryAcquire.mockResolvedValueOnce({
      acquired: false,
      holder: { kind: 'googleDrive', connectionId: 'd1', claimedAt: new Date() },
    });
    await expect(completeGitHubLakeConnection(params())).rejects.toThrow(/already connected to a Google Drive folder/i);
    expect(h.ghConnCreate).not.toHaveBeenCalled();
  });

  it('clears the pending connector and offers the placeholder rename once the connection is created', async () => {
    await completeGitHubLakeConnection(params());
    expect(h.dlRenameIfPlaceholder).toHaveBeenCalledWith('lake1', GITHUB_LAKE_PLACEHOLDER_NAME, REPO.fullName, {
      lastUpdatedByUserId: USER.id,
    });
    expect(h.recordLakeConfigChange).not.toHaveBeenCalled();
  });

  it('records the rename as a config change by the connecting user when the placeholder was replaced', async () => {
    h.dlRenameIfPlaceholder.mockResolvedValue({
      id: 'lake1',
      name: GITHUB_LAKE_PLACEHOLDER_NAME,
      createdByUserId: 'u1',
      organizationId: 'orgA',
    });
    const ownerGrant = { principalType: 'user', principalId: USER.id, role: 'owner' };
    h.grantsListByLake.mockResolvedValue([ownerGrant]);
    h.orgFindIdsWithAdminRights.mockResolvedValue(['orgA']);
    await completeGitHubLakeConnection(params());
    expect(h.recordLakeConfigChange).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: expect.objectContaining({ userId: USER.id, administeredOrgIds: ['orgA'] }),
        lake: expect.objectContaining({ id: 'lake1' }),
        grants: [ownerGrant],
        action: 'update',
        changes: [{ field: 'name', kind: 'literal', before: GITHUB_LAKE_PLACEHOLDER_NAME, after: REPO.fullName }],
      }),
      expect.objectContaining({ logger })
    );
  });

  it('keeps the pending connector and name when create loses a duplicate-key race', async () => {
    h.ghConnCreate.mockRejectedValue(Object.assign(new Error('E11000 duplicate key error'), { code: 11000 }));
    await expect(completeGitHubLakeConnection(params())).rejects.toMatchObject({ statusCode: 409 });
    expect(h.dlRenameIfPlaceholder).not.toHaveBeenCalled();
  });

  it('reports binding a lake created by the connector-first flow, once', async () => {
    h.dlFindById.mockResolvedValue({ ...ACTIVE_LAKE, pendingConnector: 'github' });
    const onPendingLakeBound = vi.fn();
    await completeGitHubLakeConnection({ ...params(), onPendingLakeBound });
    expect(onPendingLakeBound).toHaveBeenCalledOnce();
  });

  it('reports nothing when the lake was not pending', async () => {
    const onPendingLakeBound = vi.fn();
    await completeGitHubLakeConnection({ ...params(), onPendingLakeBound });
    expect(onPendingLakeBound).not.toHaveBeenCalled();
  });

  it('reports nothing when creating the connection fails', async () => {
    h.dlFindById.mockResolvedValue({ ...ACTIVE_LAKE, pendingConnector: 'github' });
    h.ghConnCreate.mockRejectedValue(new Error('write failed'));
    const onPendingLakeBound = vi.fn();
    await expect(completeGitHubLakeConnection({ ...params(), onPendingLakeBound })).rejects.toThrow('write failed');
    expect(onPendingLakeBound).not.toHaveBeenCalled();
  });

  it('does not fail the connect when the rename rejects (best-effort, logged)', async () => {
    h.dlRenameIfPlaceholder.mockRejectedValue(new Error('rename failed'));
    await expect(completeGitHubLakeConnection(params())).resolves.toMatchObject({ id: 'conn1' });
    expect(loggerMock.warn).toHaveBeenCalledWith(
      'GitHub lake connect: could not clear the pending connector or name the lake',
      expect.anything()
    );
  });

  it('does not fail the connect when consuming the flow grant rejects (best-effort, logged)', async () => {
    h.consumeGitHubLakeAuthGrant.mockRejectedValue(new Error('consume failed'));
    await expect(completeGitHubLakeConnection(params())).resolves.toMatchObject({ id: 'conn1' });
    expect(loggerMock.warn).toHaveBeenCalled();
  });
});

describe('completeGitHubLakeConnection - first ingest', () => {
  const NONCE_HASH = 'nonce-hash-a';
  const params = () => ({
    config: CONFIG,
    user: USER,
    dataLakeId: 'lake1',
    nonceHash: NONCE_HASH,
    installationId: 42,
    repositoryId: REPO.id,
    logger,
    assertAllowed: vi.fn(async () => {}),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    h.dlFindById.mockResolvedValue(ACTIVE_LAKE);
    h.verifyOrgPermission.mockResolvedValue({ id: 'orgA' });
    h.ghConnFindByDataLakeIdAny.mockResolvedValue(null);
    h.driveConnFindByDataLakeIdAny.mockResolvedValue(null);
    mockLiveGrant();
    h.listInstallerVisibleRepositories.mockResolvedValue([REPO]);
    h.getInstallation.mockResolvedValue(INSTALLATION);
    h.ghConnCreate.mockResolvedValue({ id: 'conn1', repositoryId: REPO.id, repositoryFullName: REPO.fullName });
    h.consumeGitHubLakeAuthGrant.mockResolvedValue(undefined);
    h.sendToQueue.mockResolvedValue(undefined);
    h.ghConnRecordLastError.mockResolvedValue(true);
  });

  it('enqueues the first ingest right after binding', async () => {
    await completeGitHubLakeConnection(params());
    expect(h.sendToQueue).toHaveBeenCalledWith('https://sqs.test/githubLakeIngestQueue', { connectionId: 'conn1' });
    expect(h.ghConnRecordLastError).not.toHaveBeenCalled();
  });

  it('still completes the connect when the enqueue fails, records lastError, and leaves a manual re-sync to run it', async () => {
    h.sendToQueue.mockRejectedValue(new Error('sqs down'));
    await expect(completeGitHubLakeConnection(params())).resolves.toMatchObject({ id: 'conn1' });
    expect(h.ghConnRecordLastError).toHaveBeenCalledWith(
      'conn1',
      'Initial sync could not be queued. Re-sync to start.'
    );
  });

  it('does not fail the connect when recording the enqueue failure also fails', async () => {
    h.sendToQueue.mockRejectedValue(new Error('sqs down'));
    h.ghConnRecordLastError.mockRejectedValue(new Error('db down'));
    await expect(completeGitHubLakeConnection(params())).resolves.toMatchObject({ id: 'conn1' });
  });

  it('enqueues nothing when the binding loses its race', async () => {
    h.ghConnCreate.mockRejectedValue(Object.assign(new Error('E11000 duplicate key'), { code: 11000 }));
    await expect(completeGitHubLakeConnection(params())).rejects.toThrow();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });
});

describe('verifyGitHubLakeState', () => {
  const nonceHash = 'nonce-hash-a';

  it('round-trips a valid token back to its dataLakeId', () => {
    const token = createStateToken(GITHUB_LAKE_STATE_OPTIONS, { userId: 'user-1', dataLakeId: 'lake1' }, nonceHash);
    expect(verifyGitHubLakeState(token, nonceHash, 'user-1')).toBe('lake1');
  });

  it('rejects a token minted for a different user', () => {
    const token = createStateToken(GITHUB_LAKE_STATE_OPTIONS, { userId: 'user-1', dataLakeId: 'lake1' }, nonceHash);
    expect(() => verifyGitHubLakeState(token, nonceHash, 'user-2')).toThrow(/invalid authorization state/i);
  });

  it('rejects a nonce mismatch', () => {
    const token = createStateToken(GITHUB_LAKE_STATE_OPTIONS, { userId: 'user-1', dataLakeId: 'lake1' }, nonceHash);
    expect(() => verifyGitHubLakeState(token, 'a-different-hash', 'user-1')).toThrow();
  });

  it('rejects a token minted for a different audience', () => {
    const token = createStateToken(
      { audience: 'google-drive-oauth-state', expiresIn: '10m' },
      { userId: 'user-1', dataLakeId: 'lake1' },
      nonceHash
    );
    expect(() => verifyGitHubLakeState(token, nonceHash, 'user-1')).toThrow();
  });
});

describe('buildGitHubLakeAuthorizeUrl', () => {
  const ORIGINAL_APP_URL = process.env.APP_URL;

  beforeEach(() => {
    process.env.APP_URL = 'https://app.test';
  });

  afterAll(() => {
    process.env.APP_URL = ORIGINAL_APP_URL;
  });

  function makeRes() {
    const cookies: string[] = [];
    const res = {
      getHeader: () => (cookies.length ? cookies : undefined),
      setHeader: (_name: string, value: string | string[]) => {
        cookies.length = 0;
        cookies.push(...(Array.isArray(value) ? value : [value]));
      },
    } as unknown as Response;
    return { res, cookies };
  }

  it('carries client_id, state, allow_signup=false, and a redirect_uri built from APP_URL', () => {
    const { res } = makeRes();
    const url = new URL(buildGitHubLakeAuthorizeUrl(res, CONFIG, { userId: 'user-1', dataLakeId: 'lake1' }));

    expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe(CONFIG.clientId);
    expect(url.searchParams.get('allow_signup')).toBe('false');
    expect(url.searchParams.get('redirect_uri')).toBe('https://app.test/data-lakes/github/callback');
    expect(url.searchParams.get('state')).toBeTruthy();
  });

  it('sets the github-lake-connect nonce cookie on the response', () => {
    const { res, cookies } = makeRes();
    buildGitHubLakeAuthorizeUrl(res, CONFIG, { userId: 'user-1', dataLakeId: 'lake1' });
    const cookieName = `b4m_oauth_nonce_${NONCE_SLOT.githubLakeConnect}`;
    const setCookie = cookies.find(c => c.startsWith(`${cookieName}=`));
    expect(setCookie).toBeDefined();
    expect(setCookie).toMatch(/HttpOnly/);
  });
});

describe('releaseGitHubLakeConnection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.deleteInstallation.mockResolvedValue(undefined);
    h.ghConnRelease.mockResolvedValue(true);
  });

  it('uninstalls the App and releases the row when this is the last binding', async () => {
    h.ghConnFindByInstallationId.mockResolvedValue([CONNECTION]);
    const result = await releaseGitHubLakeConnection(CONNECTION, CONFIG);
    expect(h.deleteInstallation).toHaveBeenCalledWith(CONFIG, CONNECTION.installationId);
    expect(h.ghConnRelease).toHaveBeenCalledWith(CONNECTION.id, ORG_A_OWNER);
    expect(result).toEqual({ installationRetained: false });
  });

  it('releases a personal connection scoped to its user owner', async () => {
    h.ghConnFindByInstallationId.mockResolvedValue([PERSONAL_CONN]);
    await releaseGitHubLakeConnection(PERSONAL_CONN, CONFIG);
    expect(h.ghConnRelease).toHaveBeenCalledWith(PERSONAL_CONN.id, PERSONAL_OWNER);
  });

  it('keeps the installation and only releases the row when a sibling binding remains', async () => {
    h.ghConnFindByInstallationId.mockResolvedValue([CONNECTION, { id: 'sibling', repositoryId: 999 }]);
    const result = await releaseGitHubLakeConnection(CONNECTION, CONFIG);
    expect(h.deleteInstallation).not.toHaveBeenCalled();
    expect(h.ghConnRelease).toHaveBeenCalledWith(CONNECTION.id, ORG_A_OWNER);
    expect(result).toEqual({ installationRetained: true });
  });

  it('still uninstalls when a concurrent release took the sibling binding first (no binding remains after ours)', async () => {
    const calls: string[] = [];
    h.ghConnFindByInstallationId
      .mockResolvedValueOnce([CONNECTION, { id: 'sibling', repositoryId: 999 }])
      .mockResolvedValueOnce([]);
    h.ghConnRelease.mockImplementation(async () => (calls.push('release'), true));
    h.deleteInstallation.mockImplementation(async () => void calls.push('uninstall'));
    const result = await releaseGitHubLakeConnection(CONNECTION, CONFIG);
    expect(calls).toEqual(['release', 'uninstall']);
    expect(h.deleteInstallation).toHaveBeenCalledWith(CONFIG, CONNECTION.installationId);
    expect(result).toEqual({ installationRetained: false });
  });

  it('keeps the row for retry when the uninstall fails', async () => {
    h.ghConnFindByInstallationId.mockResolvedValue([CONNECTION]);
    h.deleteInstallation.mockRejectedValue(new Error('GitHub is down'));
    await expect(releaseGitHubLakeConnection(CONNECTION, CONFIG)).rejects.toThrow('GitHub is down');
    expect(h.ghConnRelease).not.toHaveBeenCalled();
  });

  it('queues a revoke retry when a concurrent release s own row is already gone but its uninstall failed, and resolves not-retained', async () => {
    // Two bindings (A, B) share an installation. B's release wins the recount race and sees no
    // sibling left, but its uninstall call fails (a non-404 GitHub error), so B's row is already
    // deleted while the App is still installed. The failed uninstall is handed to the revoke
    // queue instead of rejecting, and that retry must finish the uninstall since
    // revokeGitHubLakeConnection can no longer find B.
    const A = {
      id: 'connA',
      organizationId: 'orgA',
      installationId: 42,
    } as unknown as IOrgGitHubLakeConnectionDocument;
    const B = {
      id: 'connB',
      organizationId: 'orgA',
      installationId: 42,
    } as unknown as IOrgGitHubLakeConnectionDocument;

    h.ghConnFindByInstallationId.mockResolvedValueOnce([A, B]).mockResolvedValueOnce([]);
    h.deleteInstallation.mockRejectedValueOnce(Object.assign(new Error('GitHub API is unavailable'), { status: 502 }));
    h.sendToQueue.mockResolvedValue(undefined);
    await expect(releaseGitHubLakeConnection(B, CONFIG)).resolves.toEqual({ installationRetained: false });
    expect(h.ghConnRelease).toHaveBeenCalledWith(B.id, ORG_A_OWNER);
    expect(h.sendToQueue).toHaveBeenCalledWith('https://sqs.test/githubLakeRevokeQueue', {
      connectionId: B.id,
      installationId: B.installationId,
    });

    h.ghConnFindById.mockResolvedValue(null);
    h.ghConnFindByInstallationId.mockResolvedValue([]);
    h.getGitHubLakeAppConfig.mockReturnValue(CONFIG);
    h.deleteInstallation.mockResolvedValueOnce(undefined);
    await expect(
      revokeGitHubLakeConnection({ connectionId: B.id, installationId: B.installationId }, logger)
    ).resolves.toBeUndefined();
    expect(h.deleteInstallation).toHaveBeenLastCalledWith(CONFIG, B.installationId);
  });

  it('rethrows the original uninstall error when the revoke-queue hand-off also fails', async () => {
    const B = {
      id: 'connB',
      organizationId: 'orgA',
      installationId: 42,
    } as unknown as IOrgGitHubLakeConnectionDocument;

    h.ghConnFindByInstallationId.mockResolvedValueOnce([CONNECTION, B]).mockResolvedValueOnce([]);
    const uninstallError = Object.assign(new Error('GitHub API is unavailable'), { status: 502 });
    h.deleteInstallation.mockRejectedValueOnce(uninstallError);
    h.sendToQueue.mockRejectedValue(new Error('sqs down'));
    await expect(releaseGitHubLakeConnection(B, CONFIG)).rejects.toBe(uninstallError);
    expect(h.ghConnRelease).toHaveBeenCalledWith(B.id, ORG_A_OWNER);
  });

  it('throws when the App is unconfigured and this is the last binding, without releasing', async () => {
    h.ghConnFindByInstallationId.mockResolvedValue([CONNECTION]);
    await expect(releaseGitHubLakeConnection(CONNECTION, null)).rejects.toThrow(/not configured/i);
    expect(h.deleteInstallation).not.toHaveBeenCalled();
    expect(h.ghConnRelease).not.toHaveBeenCalled();
  });
});

describe('requestGitHubLakeDisconnect', () => {
  const STAMP = new Date('2026-01-01T00:00:00.000Z');

  beforeEach(() => {
    vi.clearAllMocks();
    h.ghConnMarkDisconnecting.mockResolvedValue({ stamp: STAMP, created: true, previousEnabled: true });
    h.sendToQueue.mockResolvedValue(undefined);
  });

  it('marks the connection disconnecting, then enqueues the revoke message', async () => {
    await expect(requestGitHubLakeDisconnect(CONNECTION, logger)).resolves.toEqual({ queued: true });
    expect(h.ghConnMarkDisconnecting).toHaveBeenCalledWith('conn1', ORG_A_OWNER);
    expect(h.sendToQueue).toHaveBeenCalledWith('https://sqs.test/githubLakeRevokeQueue', {
      connectionId: 'conn1',
      installationId: 42,
    });
  });

  it('marks a personal connection disconnecting under its user owner', async () => {
    await expect(requestGitHubLakeDisconnect(PERSONAL_CONN, logger)).resolves.toEqual({ queued: true });
    expect(h.ghConnMarkDisconnecting).toHaveBeenCalledWith('conn1', PERSONAL_OWNER);
  });

  it('rolls back a personal mark under its user owner when the enqueue fails', async () => {
    h.sendToQueue.mockRejectedValue(new Error('sqs down'));
    h.ghConnCancelDisconnect.mockResolvedValue(true);
    await expect(requestGitHubLakeDisconnect(PERSONAL_CONN, logger)).rejects.toThrow('sqs down');
    expect(h.ghConnCancelDisconnect).toHaveBeenCalledWith('conn1', PERSONAL_OWNER, STAMP, true);
  });

  it('declines a second enqueue while a prior disconnect is still fresh', async () => {
    const conn = { ...CONNECTION, disconnectRequestedAt: new Date() };
    await expect(requestGitHubLakeDisconnect(conn, logger)).resolves.toEqual({ queued: false });
    expect(h.ghConnMarkDisconnecting).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('re-marks and re-enqueues once a pending disconnect has gone stalled', async () => {
    const conn = {
      ...CONNECTION,
      disconnectRequestedAt: new Date(Date.now() - GITHUB_DISCONNECT_STALL_MS - 1000),
    };
    await expect(requestGitHubLakeDisconnect(conn, logger)).resolves.toEqual({ queued: true });
    expect(h.ghConnMarkDisconnecting).toHaveBeenCalledWith('conn1', ORG_A_OWNER);
    expect(h.sendToQueue).toHaveBeenCalled();
  });

  it('409s when a sync claim is live, without enqueuing', async () => {
    h.ghConnMarkDisconnecting.mockResolvedValue(null);
    h.ghConnFindById.mockResolvedValue(CONNECTION);
    await expect(requestGitHubLakeDisconnect(CONNECTION, logger)).rejects.toMatchObject({ statusCode: 409 });
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('returns queued false when a concurrent DELETE stamped a fresh disconnect first', async () => {
    h.ghConnMarkDisconnecting.mockResolvedValue(null);
    h.ghConnFindById.mockResolvedValue({ ...CONNECTION, disconnectRequestedAt: new Date() });
    await expect(requestGitHubLakeDisconnect(CONNECTION, logger)).resolves.toEqual({ queued: false });
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('rolls back a mark it created when the enqueue fails, and rethrows the enqueue error', async () => {
    h.sendToQueue.mockRejectedValue(new Error('sqs down'));
    h.ghConnCancelDisconnect.mockResolvedValue(true);
    await expect(requestGitHubLakeDisconnect(CONNECTION, logger)).rejects.toThrow('sqs down');
    expect(h.ghConnCancelDisconnect).toHaveBeenCalledWith('conn1', ORG_A_OWNER, STAMP, true);
  });

  it('restores enabled: false when rolling back a mark on an already-paused connection', async () => {
    h.ghConnMarkDisconnecting.mockResolvedValue({ stamp: STAMP, created: true, previousEnabled: false });
    h.sendToQueue.mockRejectedValue(new Error('sqs down'));
    h.ghConnCancelDisconnect.mockResolvedValue(true);
    await expect(requestGitHubLakeDisconnect(CONNECTION, logger)).rejects.toThrow('sqs down');
    expect(h.ghConnCancelDisconnect).toHaveBeenCalledWith('conn1', ORG_A_OWNER, STAMP, false);
  });

  it('does not roll back a re-stamp it did not create', async () => {
    h.ghConnMarkDisconnecting.mockResolvedValue({ stamp: STAMP, created: false, previousEnabled: true });
    h.sendToQueue.mockRejectedValue(new Error('sqs down'));
    await expect(requestGitHubLakeDisconnect(CONNECTION, logger)).rejects.toThrow('sqs down');
    expect(h.ghConnCancelDisconnect).not.toHaveBeenCalled();
  });

  it('rethrows the enqueue error, not the rollback error, and logs the rollback failure', async () => {
    const enqueueError = new Error('sqs down');
    h.sendToQueue.mockRejectedValue(enqueueError);
    h.ghConnCancelDisconnect.mockRejectedValue(new Error('mongo down'));
    await expect(requestGitHubLakeDisconnect(CONNECTION, logger)).rejects.toBe(enqueueError);
    expect(loggerMock.error).toHaveBeenCalled();
  });
});

describe('revokeGitHubLakeConnection', () => {
  const LAKE_ID = 'lake1';
  const LAKE = { id: LAKE_ID, organizationId: 'orgA', datalakeTag: 'datalake:lake1' } as never;

  beforeEach(() => {
    vi.clearAllMocks();
    h.getGitHubLakeAppConfig.mockReturnValue(CONFIG);
    h.ghConnFindById.mockResolvedValue(CONNECTION);
    h.dlFindById.mockResolvedValue(LAKE);
    h.ghConnFindByInstallationId.mockResolvedValue([CONNECTION]);
    h.fabFilesFindByGitHubConnectionIdInDataLake.mockResolvedValue([]);
    h.ghConnDisableIfNoLiveSyncClaim.mockResolvedValue({ wasEnabled: true });
    h.ghConnTouchDisconnect.mockResolvedValue(true);
    h.purgeConnectionIngestedFiles.mockResolvedValue({ remaining: false });
    h.deleteInstallation.mockResolvedValue(undefined);
    h.ghConnRelease.mockResolvedValue(true);
    h.sendToQueue.mockResolvedValue(undefined);
  });

  it('is a no-op when the connection is already gone (idempotent for a duplicate webhook delivery)', async () => {
    h.ghConnFindById.mockResolvedValue(null);
    await expect(
      revokeGitHubLakeConnection({ connectionId: 'conn1', installationId: 42 }, logger)
    ).resolves.toBeUndefined();
    expect(h.dlFindById).not.toHaveBeenCalled();
    expect(h.ghConnDisableIfNoLiveSyncClaim).not.toHaveBeenCalled();
    expect(h.ghConnRelease).not.toHaveBeenCalled();
  });

  it('does not uninstall a revoke retry when the released connection s installation still has another binding', async () => {
    h.ghConnFindById.mockResolvedValue(null);
    h.ghConnFindByInstallationId.mockResolvedValue([{ id: 'other', repositoryId: 999 }]);
    await expect(
      revokeGitHubLakeConnection({ connectionId: 'conn1', installationId: 42 }, logger)
    ).resolves.toBeUndefined();
    expect(h.deleteInstallation).not.toHaveBeenCalled();
  });

  it('rethrows a failed uninstall on a connection-gone retry so SQS keeps retrying it', async () => {
    h.ghConnFindById.mockResolvedValue(null);
    h.ghConnFindByInstallationId.mockResolvedValue([]);
    h.deleteInstallation.mockRejectedValue(Object.assign(new Error('GitHub API is unavailable'), { status: 502 }));
    await expect(revokeGitHubLakeConnection({ connectionId: 'conn1', installationId: 42 }, logger)).rejects.toThrow(
      'GitHub API is unavailable'
    );
    expect(h.deleteInstallation).toHaveBeenCalledWith(CONFIG, 42);
  });

  it('only releases the connection/installation claim when its lake is already gone', async () => {
    h.dlFindById.mockResolvedValue(null);
    await revokeGitHubLakeConnection({ connectionId: 'conn1', installationId: 42 }, logger);
    expect(h.ghConnDisableIfNoLiveSyncClaim).not.toHaveBeenCalled();
    expect(h.purgeConnectionIngestedFiles).not.toHaveBeenCalled();
    expect(h.ghConnRelease).toHaveBeenCalledWith(CONNECTION.id, ORG_A_OWNER);
  });

  it('disconnects (disable, purge, release) when the connection and its lake both still exist', async () => {
    await revokeGitHubLakeConnection({ connectionId: 'conn1', installationId: 42 }, logger);
    expect(h.ghConnDisableIfNoLiveSyncClaim).toHaveBeenCalledWith('conn1', ORG_A_OWNER);
    expect(h.ghConnTouchDisconnect).toHaveBeenCalledWith('conn1', ORG_A_OWNER);
    expect(h.purgeConnectionIngestedFiles).toHaveBeenCalledWith(
      LAKE,
      expect.any(Function),
      expect.objectContaining({ connectionId: 'conn1', logger, sliceSize: REVOKE_PURGE_SLICE_SIZE })
    );
    expect(h.purgeConnectionIngestedFiles.mock.calls[0][2].restore).toBeUndefined();
    expect(h.deleteSkipsForSource).toHaveBeenCalledWith(LAKE_ID, 'github');
    expect(h.ghConnRelease).toHaveBeenCalledWith(CONNECTION.id, ORG_A_OWNER);
  });

  it('disconnects a personal connection under its user owner', async () => {
    h.ghConnFindById.mockResolvedValue(PERSONAL_CONN);
    h.dlFindById.mockResolvedValue({ id: 'lake1', datalakeTag: 'datalake:lake1' });
    h.ghConnFindByInstallationId.mockResolvedValue([PERSONAL_CONN]);
    await revokeGitHubLakeConnection({ connectionId: 'conn1', installationId: 42 }, logger);
    expect(h.ghConnDisableIfNoLiveSyncClaim).toHaveBeenCalledWith('conn1', PERSONAL_OWNER);
    expect(h.ghConnTouchDisconnect).toHaveBeenCalledWith('conn1', PERSONAL_OWNER);
    expect(h.ghConnRelease).toHaveBeenCalledWith('conn1', PERSONAL_OWNER);
  });

  it('re-enqueues itself and skips release when the purge reports files remaining', async () => {
    h.purgeConnectionIngestedFiles.mockResolvedValue({ remaining: true });
    await revokeGitHubLakeConnection({ connectionId: 'conn1', installationId: 42 }, logger);
    expect(h.sendToQueue).toHaveBeenCalledWith('https://sqs.test/githubLakeRevokeQueue', {
      connectionId: 'conn1',
      installationId: 42,
    });
    expect(h.ghConnRelease).not.toHaveBeenCalled();
    expect(h.deleteInstallation).not.toHaveBeenCalled();
    expect(h.deleteSkipsForSource).not.toHaveBeenCalled();
  });

  it('does not re-enable the connection when the purge fails, since the App has lost access', async () => {
    h.purgeConnectionIngestedFiles.mockRejectedValue(new Error('storage blip'));
    await expect(revokeGitHubLakeConnection({ connectionId: 'conn1', installationId: 42 }, logger)).rejects.toThrow(
      'storage blip'
    );
    expect(h.purgeConnectionIngestedFiles.mock.calls[0][2].restore).toBeUndefined();
    expect(h.ghConnRelease).not.toHaveBeenCalled();
  });

  it('propagates the 409 a live sync raises, so the caller lets SQS retry the message', async () => {
    h.ghConnDisableIfNoLiveSyncClaim.mockResolvedValue(null);
    await expect(
      revokeGitHubLakeConnection({ connectionId: 'conn1', installationId: 42 }, logger)
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(h.purgeConnectionIngestedFiles).not.toHaveBeenCalled();
    expect(h.ghConnRelease).not.toHaveBeenCalled();
  });
});

describe('releaseGitHubLakeConnectionForLake', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getGitHubLakeAppConfig.mockReturnValue(CONFIG);
    h.deleteInstallation.mockResolvedValue(undefined);
    h.ghConnRelease.mockResolvedValue(true);
  });

  it('returns null and releases nothing when the lake has no GitHub connection', async () => {
    h.ghConnFindByDataLakeIdAny.mockResolvedValue(null);
    await expect(releaseGitHubLakeConnectionForLake('lake1')).resolves.toBeNull();
    expect(h.deleteInstallation).not.toHaveBeenCalled();
    expect(h.ghConnRelease).not.toHaveBeenCalled();
  });

  it('delegates to releaseGitHubLakeConnection and returns its installationRetained result', async () => {
    h.ghConnFindByDataLakeIdAny.mockResolvedValue(CONNECTION);
    h.ghConnFindByInstallationId.mockResolvedValue([CONNECTION]);
    await expect(releaseGitHubLakeConnectionForLake('lake1')).resolves.toEqual({ installationRetained: false });
    expect(h.deleteInstallation).toHaveBeenCalledWith(CONFIG, CONNECTION.installationId);
    expect(h.ghConnRelease).toHaveBeenCalledWith(CONNECTION.id, ORG_A_OWNER);
  });
});

describe('GitHub connection enable helpers', () => {
  beforeEach(() => vi.clearAllMocks());

  it('disables and re-enables the lake s binding', async () => {
    h.ghConnSetEnabledForLake.mockResolvedValue(true);
    await expect(disableGitHubConnectionForLake('lake1')).resolves.toBe(true);
    expect(h.ghConnSetEnabledForLake).toHaveBeenLastCalledWith('lake1', false);
    await expect(enableGitHubConnectionForLake('lake1')).resolves.toBe(true);
    expect(h.ghConnSetEnabledForLake).toHaveBeenLastCalledWith('lake1', true);
  });
});

describe('requireGitHubLakeAppConfig', () => {
  it('returns a configured App unchanged', () => {
    const config = { appId: '1', slug: 's', privateKey: 'k', clientId: 'c', clientSecret: 'x' };
    expect(requireGitHubLakeAppConfig(config)).toBe(config);
  });

  it('throws an expected 503 naming the missing App when unconfigured', () => {
    expect(() => requireGitHubLakeAppConfig(null)).toThrow(
      expect.objectContaining({
        statusCode: 503,
        expected: true,
        message: expect.stringMatching(/^GitHub App not configured/),
      })
    );
  });
});
