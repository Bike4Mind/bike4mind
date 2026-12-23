import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DATA_LAKE_STATUSES } from '@bike4mind/common';
import type { LakeConnectionOwner } from '@bike4mind/common';

const orgAOwner: LakeConnectionOwner = { kind: 'organization', organizationId: 'orgA' };

// Unit-level test of the connect handler's gate + org-credential capture. The repository layer,
// AWS/SQS, auth gate, and crypto are mocked; the Drive folder-id validation runs for real.
const h = vi.hoisted(() => ({
  claimTryAcquire: vi.fn(async () => ({ acquired: true })),
  claimRelease: vi.fn(async () => true),
  verifyOrgPermission: vi.fn(),
  decryptToken: vi.fn(),
  isEncrypted: vi.fn(),
  sendToQueue: vi.fn(),
  dlFindById: vi.fn(),
  dlClearPendingConnector: vi.fn(),
  userFindById: vi.fn(),
  connFindByDriveFolderId: vi.fn(),
  connCreate: vi.fn(),
  connUpdateCredential: vi.fn(),
  connRelease: vi.fn(),
  getValidUserDriveAccessToken: vi.fn(),
  createDriveClient: vi.fn(),
  getFolderAccess: vi.fn(),
  probeConnectedFolder: vi.fn(),
  connUpdateHealth: vi.fn(),
  ghConnFindByDataLakeIdAny: vi.fn(),
  gatedFlags: [] as string[],
  assertLakePlanAllowed: vi.fn(),
}));

// The plan gate has its own tests (server/entitlements/lakePlanGate.test.ts).
vi.mock('@server/entitlements/lakePlanGate', () => ({ assertLakePlanAllowed: h.assertLakePlanAllowed }));
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const routes: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign((req: { method?: string }, res: unknown) => routes[req.method ?? 'GET']?.(req, res), {
      use: () => chain,
      get: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.GET = fns[fns.length - 1]), chain),
      post: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.POST = fns[fns.length - 1]), chain),
    });
    return chain;
  },
}));
// Records which flags the route gates on, so a test can pin that the GitHub flag is not one of them.
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({
  requireFeatureEnabled: (flag: string) => (h.gatedFlags.push(flag), () => {}),
}));
vi.mock('@bike4mind/server-utils/utils/orgAccess', () => ({ verifyOrgPermission: h.verifyOrgPermission }));
// common.ts reads Config at import (needs a real SST Resource), so importOriginal crashes: take the real
// isTerminalDriveGrantError from its Config-free module instead.
vi.mock('@bike4mind/server-utils/integrations/google/drive/common', async () => ({
  getValidUserDriveAccessToken: h.getValidUserDriveAccessToken,
  isTerminalDriveGrantError: (
    await vi.importActual<typeof import('@bike4mind/server-utils/integrations/google/drive/driveGrantErrors')>(
      '@bike4mind/server-utils/integrations/google/drive/driveGrantErrors'
    )
  ).isTerminalDriveGrantError,
}));
// Keep isValidDriveFolderId real (the folder-id validation runs for real); mock only the Drive calls.
vi.mock('@bike4mind/server-utils/integrations/google/drive/driveClient', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/server-utils/integrations/google/drive/driveClient')>();
  return {
    ...actual,
    createDriveClient: h.createDriveClient,
    getFolderAccess: h.getFolderAccess,
    probeConnectedFolder: h.probeConnectedFolder,
  };
});
vi.mock('@bike4mind/server-utils/security/tokenEncryption', () => ({ decryptToken: h.decryptToken }));
vi.mock('@bike4mind/server-utils/security/secretEncryption', () => ({ isEncrypted: h.isEncrypted }));
vi.mock('@bike4mind/server-utils/utils/sqs', () => ({ sendToQueue: h.sendToQueue }));
vi.mock('sst', () => ({ Resource: { driveLakeIngestQueue: { url: 'queue-url' } } }));
vi.mock('@bike4mind/database', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/database')>();
  return {
    ...actual,
    dataLakeRepository: {
      ...actual.dataLakeRepository,
      findById: h.dlFindById,
      clearPendingConnector: h.dlClearPendingConnector,
    },
    User: { findById: h.userFindById },
    lakeConnectorClaimRepository: {
      ...actual.lakeConnectorClaimRepository,
      tryAcquire: h.claimTryAcquire,
      releaseByConnectionId: h.claimRelease,
    },
    orgGitHubLakeConnectionRepository: {
      ...actual.orgGitHubLakeConnectionRepository,
      findByDataLakeIdAny: h.ghConnFindByDataLakeIdAny,
    },
    orgGoogleDriveConnectionRepository: {
      ...actual.orgGoogleDriveConnectionRepository,
      findByDriveFolderId: h.connFindByDriveFolderId,
      create: h.connCreate,
      updateCredential: h.connUpdateCredential,
      release: h.connRelease,
      updateHealth: h.connUpdateHealth,
    },
  };
});

import handler from '../drive-sync';
import { BadRequestError, ForbiddenError } from '@bike4mind/server-utils/utils/errors';

const FOLDER_ID = 'Folder_Abc-123';

const makeRes = () => {
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  return { res: { json, status } as never, json, status };
};
const makeReq = (body: Record<string, unknown>, user = { id: 'u1', isAdmin: false }) =>
  ({ method: 'POST', body, user, logger: { error: vi.fn(), warn: vi.fn() } }) as never;
const run = (req: unknown, res: unknown) => (handler as (req: unknown, res: unknown) => Promise<void>)(req, res);

describe('POST /api/data-lakes/drive-sync - org-owned connect (D1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // origin: 'connector-fed' so these unrelated tests clear the origin gate; its own polarity is
    // pinned separately below (curated / no-origin-stored / connector-fed cases).
    h.dlFindById.mockResolvedValue({ id: 'lake1', organizationId: 'orgA', status: 'active', origin: 'connector-fed' });
    h.verifyOrgPermission.mockResolvedValue({ id: 'orgA' });
    h.userFindById.mockResolvedValue({ googleDrive: { refreshToken: 'enc-refresh' } });
    h.isEncrypted.mockReturnValue(true);
    h.decryptToken.mockReturnValue('plain-refresh');
    h.connFindByDriveFolderId.mockResolvedValue(null);
    h.connCreate.mockResolvedValue({ id: 'conn1' });
    h.connUpdateCredential.mockResolvedValue({ id: 'conn1' });
    h.connRelease.mockResolvedValue(true);
    h.connUpdateHealth.mockResolvedValue(undefined);
    h.probeConnectedFolder.mockResolvedValue({ reachable: true });
    h.getValidUserDriveAccessToken.mockResolvedValue('user-access-token');
    h.createDriveClient.mockReturnValue({});
    h.getFolderAccess.mockResolvedValue({ ok: true, exists: true, isFolder: true, canRead: true });
    h.ghConnFindByDataLakeIdAny.mockResolvedValue(null);
    h.dlClearPendingConnector.mockResolvedValue(undefined);
    h.sendToQueue.mockResolvedValue(undefined);
    h.assertLakePlanAllowed.mockResolvedValue(undefined);
  });

  it('captures the org-owned credential on the connection and enqueues ingest', async () => {
    const { res, status } = makeRes();
    await run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID, folderName: 'Docs' }), res);

    expect(h.connCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'orgA',
        authMode: 'oauth',
        driveFolderId: FOLDER_ID,
        targetDataLakeId: 'lake1',
        oauthRefreshToken: 'enc-refresh', // the encrypted value, copied verbatim
        connectedBy: 'u1',
      })
    );
    expect(h.sendToQueue).toHaveBeenCalledWith('queue-url', { connectionId: 'conn1' });
    expect(status).toHaveBeenCalledWith(202);
    // The gate is checked against the LAKE's org, never a caller-supplied one.
    expect(h.verifyOrgPermission).toHaveBeenCalledWith(expect.anything(), 'orgA', 'manageContent');
  });

  it('refuses an MCP key before reading the lake or the Drive credential', async () => {
    const req = makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID });
    Object.assign(req, { apiKeyInfo: { keyId: 'k1', scopes: ['datalake:write'], exposureCeiling: 'private' } });

    await expect(run(req, makeRes().res)).rejects.toBeInstanceOf(ForbiddenError);

    expect(h.dlFindById).not.toHaveBeenCalled();
    expect(h.userFindById).not.toHaveBeenCalled();
    expect(h.connCreate).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('still connects for a plain key holding datalake:write', async () => {
    const req = makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID });
    Object.assign(req, { apiKeyInfo: { keyId: 'k1', scopes: ['datalake:write'] } });
    const { res, status } = makeRes();

    await run(req, res);

    expect(status).toHaveBeenCalledWith(202);
    expect(h.sendToQueue).toHaveBeenCalledWith('queue-url', { connectionId: 'conn1' });
  });

  it('checks the paid plan against the lake organization', async () => {
    const req = makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID });
    await run(req, makeRes().res);
    expect(h.assertLakePlanAllowed).toHaveBeenCalledWith(req, 'orgA');
  });

  it('checks the paid plan with no organization id for a personal lake', async () => {
    h.dlFindById.mockResolvedValue({
      id: 'lake1',
      organizationId: undefined,
      status: 'active',
      origin: 'connector-fed',
      createdByUserId: 'u1',
    });
    const req = makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID });
    await run(req, makeRes().res);
    expect(h.assertLakePlanAllowed).toHaveBeenCalledWith(req, undefined);
  });

  it('rejects with the plan error before any credential read or connection write when the gate refuses', async () => {
    const refusal = new ForbiddenError('Data lakes need a paid plan', { code: 'DATA_LAKE_PLAN_REQUIRED' });
    h.assertLakePlanAllowed.mockRejectedValueOnce(refusal);
    await expect(run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), makeRes().res)).rejects.toBe(refusal);
    expect(h.userFindById).not.toHaveBeenCalled();
    expect(h.getValidUserDriveAccessToken).not.toHaveBeenCalled();
    expect(h.connCreate).not.toHaveBeenCalled();
    expect(h.connUpdateCredential).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('refuses to claim a folder the connecting user cannot read (anti-squat gate)', async () => {
    // Drive 404s a folder the caller can't see, so getFolderAccess reports it as non-existent - the
    // claim must be refused so a manager can't squat a folder id belonging to another org.
    h.getFolderAccess.mockResolvedValue({ ok: true, exists: false, isFolder: false, canRead: false });
    const { res } = makeRes();
    await expect(run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res)).rejects.toThrow(
      /do not have access/i
    );
    expect(h.connCreate).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  describe('a re-sync of a folder that has gone', () => {
    const connection = (overrides: Record<string, unknown> = {}) => ({
      id: 'conn1',
      targetDataLakeId: 'lake1',
      connectedBy: 'u1',
      status: 'connected',
      ...overrides,
    });
    const resync = async (req = makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID })) => {
      const { res } = makeRes();
      await expect(run(req, res)).rejects.toThrow(/do not have access/i);
    };

    beforeEach(() => {
      h.getFolderAccess.mockResolvedValue({ ok: true, exists: false, isFolder: false, canRead: false });
      h.connFindByDriveFolderId.mockResolvedValue(connection());
      h.probeConnectedFolder.mockResolvedValue({ reachable: false, reason: 'not_found' });
    });

    it("parks the caller's own connected connection in needs_reconnect and still refuses", async () => {
      await resync();
      expect(h.probeConnectedFolder).toHaveBeenCalledWith(expect.anything(), FOLDER_ID);
      expect(h.connUpdateHealth).toHaveBeenCalledWith('conn1', {
        status: 'needs_reconnect',
        lastError: expect.any(String),
      });
      expect(h.connCreate).not.toHaveBeenCalled();
    });

    it.each([
      ['another user connected it', { connectedBy: 'someone-else' }],
      ['it targets a different lake', { targetDataLakeId: 'lake2' }],
      ['it is mid-sync', { status: 'syncing' }],
      ['a disconnect is requested', { disconnectRequestedAt: new Date() }],
    ])('leaves the connection alone when %s', async (_label, overrides) => {
      h.connFindByDriveFolderId.mockResolvedValue(connection(overrides));
      await resync();
      expect(h.connUpdateHealth).not.toHaveBeenCalled();
    });

    it('does not probe a connection it will not park', async () => {
      h.connFindByDriveFolderId.mockResolvedValue(connection({ connectedBy: 'someone-else' }));
      await resync();
      expect(h.probeConnectedFolder).not.toHaveBeenCalled();
    });

    it('leaves the connection alone when the probe cannot reach a verdict, and logs it', async () => {
      h.probeConnectedFolder.mockRejectedValue(new Error('Backend Error'));
      const req = makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID });
      await resync(req);
      expect(h.connUpdateHealth).not.toHaveBeenCalled();
      expect((req as { logger: { warn: unknown } }).logger.warn).toHaveBeenCalled();
    });

    it('leaves the connection alone when the folder is still reachable for the connector', async () => {
      h.probeConnectedFolder.mockResolvedValue({ reachable: true });
      await resync();
      expect(h.connUpdateHealth).not.toHaveBeenCalled();
    });

    it('still refuses when no connection exists for the folder', async () => {
      h.connFindByDriveFolderId.mockResolvedValue(null);
      await resync();
      expect(h.probeConnectedFolder).not.toHaveBeenCalled();
      expect(h.connUpdateHealth).not.toHaveBeenCalled();
    });
  });

  describe('a re-sync after the user revoked Google access', () => {
    const REVOKED = 'Google Drive access was revoked - reconnect required';
    const connection = (overrides: Record<string, unknown> = {}) => ({
      id: 'conn1',
      targetDataLakeId: 'lake1',
      connectedBy: 'u1',
      status: 'connected',
      ...overrides,
    });
    const body = { dataLakeId: 'lake1', driveFolderId: FOLDER_ID };

    beforeEach(() => {
      h.connFindByDriveFolderId.mockResolvedValue(connection());
    });

    it('refreshes once, and a revoked grant marks the connection credential_error and answers 400', async () => {
      h.getFolderAccess.mockResolvedValue({ ok: false, reason: 'unauthorized' });
      h.getValidUserDriveAccessToken
        .mockResolvedValueOnce('stale-token')
        .mockRejectedValueOnce(new BadRequestError(REVOKED));
      const { res } = makeRes();

      const failure = await run(makeReq(body), res).catch((e: unknown) => e);

      expect(failure).toBeInstanceOf(BadRequestError);
      expect(failure).toHaveProperty('message', REVOKED);
      expect(h.getValidUserDriveAccessToken).toHaveBeenCalledTimes(2);
      expect(h.getValidUserDriveAccessToken).toHaveBeenNthCalledWith(1, 'u1', { forceRefresh: false });
      expect(h.getValidUserDriveAccessToken).toHaveBeenNthCalledWith(2, 'u1', { forceRefresh: true });
      expect(h.connUpdateHealth).toHaveBeenCalledWith('conn1', { status: 'credential_error', lastError: REVOKED });
      expect(h.sendToQueue).not.toHaveBeenCalled();
      expect(h.connCreate).not.toHaveBeenCalled();
    });

    it('marks credential_error on a raw Google invalid_grant body, not only on a BadRequestError', async () => {
      const gaxiosInvalidGrant = Object.assign(new Error('Request failed with status code 400'), {
        response: { status: 400, data: { error: 'invalid_grant' } },
      });
      h.getFolderAccess.mockResolvedValue({ ok: false, reason: 'unauthorized' });
      h.getValidUserDriveAccessToken.mockResolvedValueOnce('stale-token').mockRejectedValueOnce(gaxiosInvalidGrant);
      const { res } = makeRes();

      const failure = await run(makeReq(body), res).catch((e: unknown) => e);

      expect(failure).toBe(gaxiosInvalidGrant);
      expect(h.connUpdateHealth).toHaveBeenCalledWith('conn1', {
        status: 'credential_error',
        lastError: 'Request failed with status code 400',
      });
    });

    it('rethrows a transient forced-refresh failure as-is and does not mark the connection', async () => {
      const blip = new Error('Backend Error');
      h.getFolderAccess.mockResolvedValue({ ok: false, reason: 'unauthorized' });
      h.getValidUserDriveAccessToken.mockResolvedValueOnce('stale-token').mockRejectedValueOnce(blip);
      const { res } = makeRes();

      const failure = await run(makeReq(body), res).catch((e: unknown) => e);

      expect(failure).toBe(blip);
      expect(h.connUpdateHealth).not.toHaveBeenCalled();
    });

    it('still answers the revoked 400 and warns when marking the connection fails', async () => {
      h.getFolderAccess.mockResolvedValue({ ok: false, reason: 'unauthorized' });
      h.getValidUserDriveAccessToken
        .mockResolvedValueOnce('stale-token')
        .mockRejectedValueOnce(new BadRequestError(REVOKED));
      h.connUpdateHealth.mockRejectedValueOnce(new Error('mongo down'));
      const req = makeReq(body);
      const { res } = makeRes();

      const failure = await run(req, res).catch((e: unknown) => e);

      expect(failure).toBeInstanceOf(BadRequestError);
      expect(failure).toHaveProperty('message', REVOKED);
      expect((req as { logger: { warn: unknown } }).logger.warn).toHaveBeenCalled();
    });

    it('marks credential_error when the first, non-forced token fetch is already unusable', async () => {
      h.getValidUserDriveAccessToken.mockRejectedValueOnce(
        new BadRequestError('Google Drive refresh token unreadable - reconnect required')
      );
      const { res } = makeRes();

      const failure = await run(makeReq(body), res).catch((e: unknown) => e);

      expect(failure).toBeInstanceOf(BadRequestError);
      expect(h.connUpdateHealth).toHaveBeenCalledWith('conn1', expect.objectContaining({ status: 'credential_error' }));
      expect(h.getFolderAccess).not.toHaveBeenCalled();
    });

    it('proceeds normally when the forced refresh mints a token Drive accepts', async () => {
      h.getFolderAccess
        .mockResolvedValueOnce({ ok: false, reason: 'unauthorized' })
        .mockResolvedValueOnce({ ok: true, exists: true, isFolder: true, canRead: true });
      h.getValidUserDriveAccessToken.mockResolvedValueOnce('stale-token').mockResolvedValueOnce('fresh-token');
      const { res, status } = makeRes();

      await run(makeReq(body), res);

      expect(h.createDriveClient).toHaveBeenNthCalledWith(2, 'fresh-token');
      expect(status).toHaveBeenCalledWith(202);
      expect(h.sendToQueue).toHaveBeenCalledWith('queue-url', expect.objectContaining({ connectionId: 'conn1' }));
      expect(h.connUpdateHealth).not.toHaveBeenCalledWith(
        'conn1',
        expect.objectContaining({ status: 'credential_error' })
      );
    });

    it('answers 400 and marks credential_error when Drive still refuses a freshly refreshed token', async () => {
      h.getFolderAccess.mockResolvedValue({ ok: false, reason: 'unauthorized' });
      const { res } = makeRes();

      const failure = await run(makeReq(body), res).catch((e: unknown) => e);

      expect(failure).toBeInstanceOf(BadRequestError);
      expect(failure).toHaveProperty('message', expect.stringMatching(/rejected the access/i));
      expect(h.getFolderAccess).toHaveBeenCalledTimes(2);
      expect(h.connUpdateHealth).toHaveBeenCalledWith('conn1', {
        status: 'credential_error',
        lastError: expect.stringMatching(/rejected the access/i),
      });
      expect(h.sendToQueue).not.toHaveBeenCalled();
    });

    it.each([
      ['it belongs to another user', { connectedBy: 'someone-else' }],
      ['it is mid-sync', { status: 'syncing' }],
      ['it is already needs_reconnect', { status: 'needs_reconnect' }],
      ['it targets a different lake', { targetDataLakeId: 'lake2' }],
      ['a disconnect is requested', { disconnectRequestedAt: new Date() }],
    ])('still answers 400 but writes no credential_error when %s', async (_label, overrides) => {
      h.connFindByDriveFolderId.mockResolvedValue(connection(overrides));
      h.getFolderAccess.mockResolvedValue({ ok: false, reason: 'unauthorized' });
      h.getValidUserDriveAccessToken
        .mockResolvedValueOnce('stale-token')
        .mockRejectedValueOnce(new BadRequestError(REVOKED));
      const { res } = makeRes();

      await expect(run(makeReq(body), res)).rejects.toThrow(REVOKED);
      expect(h.connUpdateHealth).not.toHaveBeenCalled();
    });
  });

  it('tells the user Drive is throttling us rather than that they lost access to their folder', async () => {
    // The conflation this guards: a throttled probe used to come back `exists: false`, so the user
    // was told they had no access to a folder they own and went hunting a permission problem that
    // did not exist. The claim is still refused - it just says the true reason.
    h.getFolderAccess.mockResolvedValue({ ok: false, reason: 'rate_limited', detail: '429' });
    const { res } = makeRes();
    await expect(run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res)).rejects.toThrow(
      /rate-limiting/i
    );
    expect(h.connFindByDriveFolderId).not.toHaveBeenCalled();
    expect(h.connCreate).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('rejects a readable id that is a file, not a folder', async () => {
    h.getFolderAccess.mockResolvedValue({ ok: true, exists: true, isFolder: false, canRead: true });
    const { res } = makeRes();
    await expect(run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res)).rejects.toThrow(/not a folder/i);
    expect(h.connCreate).not.toHaveBeenCalled();
  });

  it('rejects a credential that is not stored encrypted (never persists a plaintext token)', async () => {
    h.isEncrypted.mockReturnValue(false);
    const { res } = makeRes();
    await expect(run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res)).rejects.toThrow(
      /not stored securely/i
    );
    expect(h.connCreate).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('rejects when the connecting user has no Drive refresh token (must connect Drive first)', async () => {
    h.userFindById.mockResolvedValue({ googleDrive: null });
    const { res } = makeRes();
    await expect(run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res)).rejects.toThrow(
      /connect your google drive/i
    );
    expect(h.connCreate).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('rejects an unreadable (undecryptable) credential rather than persisting a dead connection', async () => {
    h.decryptToken.mockImplementation(() => {
      throw new Error('bad key');
    });
    const { res } = makeRes();
    await expect(run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res)).rejects.toThrow(/unreadable/i);
    expect(h.connCreate).not.toHaveBeenCalled();
  });

  it('gates on org owner/manager - a denied verifyOrgPermission stops the connect', async () => {
    h.verifyOrgPermission.mockRejectedValue(new Error('Organization not found'));
    const { res } = makeRes();
    await expect(run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res)).rejects.toThrow(
      /organization not found/i
    );
    expect(h.userFindById).not.toHaveBeenCalled(); // gate runs before credential capture
    expect(h.connCreate).not.toHaveBeenCalled();
  });

  it('connects a personal (org-less) lake for its creator, storing no org credential', async () => {
    h.dlFindById.mockResolvedValue({
      id: 'lake1',
      organizationId: undefined,
      status: 'active',
      origin: 'connector-fed',
      createdByUserId: 'u1',
    });
    const { res, status } = makeRes();
    await run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res);

    expect(h.verifyOrgPermission).not.toHaveBeenCalled();
    expect(h.connCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        driveFolderId: FOLDER_ID,
        targetDataLakeId: 'lake1',
        connectedBy: 'u1',
      })
    );
    // A personal connection carries no org-owned credential copy: it syncs on the owner's live grant.
    const created = h.connCreate.mock.calls[0][0] as Record<string, unknown>;
    expect(created).not.toHaveProperty('organizationId');
    expect(created).not.toHaveProperty('oauthRefreshToken');
    expect(status).toHaveBeenCalledWith(202);
  });

  it('404s a non-creator on a personal (org-less) lake, before any Drive call', async () => {
    h.dlFindById.mockResolvedValue({
      id: 'lake1',
      organizationId: undefined,
      status: 'active',
      origin: 'connector-fed',
      createdByUserId: 'owner2',
    });
    const { res } = makeRes();
    await expect(run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res)).rejects.toThrow(/not found/i);

    expect(h.verifyOrgPermission).not.toHaveBeenCalled();
    expect(h.getFolderAccess).not.toHaveBeenCalled();
    expect(h.connCreate).not.toHaveBeenCalled();
  });

  it('refreshes a personal connection on reuse, writing no credential', async () => {
    h.dlFindById.mockResolvedValue({
      id: 'lake1',
      organizationId: undefined,
      status: 'active',
      origin: 'connector-fed',
      createdByUserId: 'u1',
    });
    h.connFindByDriveFolderId.mockResolvedValue({ id: 'conn1', targetDataLakeId: 'lake1' });
    const { res, status } = makeRes();
    await run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res);

    expect(h.connUpdateCredential).toHaveBeenCalledWith('conn1', { kind: 'user', userId: 'u1' }, null, 'u1');
    expect(status).toHaveBeenCalledWith(202);
  });

  it.each(DATA_LAKE_STATUSES.filter(s => s !== 'draft' && s !== 'active'))(
    'refuses to connect a folder to a lake in %s status',
    async status => {
      // Otherwise the connect door hands a non-writable lake an `enabled: true` connection and the
      // poll enqueues it forever - work the ingest guard then drops every time - while the UI toasts
      // a sync that will never happen. Same draft/active rule as the batch-create and presign doors.
      h.dlFindById.mockResolvedValue({ id: 'lake1', organizationId: 'orgA', status });
      const { res } = makeRes();
      await expect(run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res)).rejects.toThrow(
        new RegExp(`'${status}' status`)
      );
      // Gated before the credential capture and the Drive read probe, so a refused connect costs
      // neither; and nothing is written.
      expect(h.userFindById).not.toHaveBeenCalled();
      expect(h.getFolderAccess).not.toHaveBeenCalled();
      expect(h.connCreate).not.toHaveBeenCalled();
      expect(h.connUpdateCredential).not.toHaveBeenCalled();
      expect(h.sendToQueue).not.toHaveBeenCalled();
    }
  );

  it('connects a draft lake (the first sync of a freshly created lake)', async () => {
    h.dlFindById.mockResolvedValue({ id: 'lake1', organizationId: 'orgA', status: 'draft', origin: 'connector-fed' });
    const { res, status } = makeRes();
    await run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res);
    expect(h.connCreate).toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(202);
  });

  it('404s an unknown lake', async () => {
    h.dlFindById.mockResolvedValue(null);
    const { res } = makeRes();
    await expect(run(makeReq({ dataLakeId: 'nope', driveFolderId: FOLDER_ID }), res)).rejects.toThrow(/not found/i);
  });

  it('409s a NEW claim on a lake a GitHub repository already feeds (guard runs on the create branch, after the folder probe)', async () => {
    h.ghConnFindByDataLakeIdAny.mockResolvedValue({ id: 'gh1', targetDataLakeId: 'lake1' });
    const { res } = makeRes();
    await expect(run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/already connected to a GitHub repository/i),
    });
    expect(h.ghConnFindByDataLakeIdAny).toHaveBeenCalledWith('lake1');
    // Credential capture and the Drive folder probe now legitimately happen before the guard - only
    // the write itself must be refused.
    expect(h.connCreate).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
    // The legacy-row check runs under the claim, so the refusal must hand the claim back.
    const [{ connectionId }] = h.claimTryAcquire.mock.calls[0] as unknown as [{ connectionId: string }];
    expect(h.claimRelease).toHaveBeenCalledWith(connectionId);
  });

  it('takes the lake claim on a NEW connect and writes the row under the claimed id', async () => {
    const { res } = makeRes();
    await run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res);

    expect(h.claimTryAcquire).toHaveBeenCalledWith(expect.objectContaining({ lakeId: 'lake1', kind: 'googleDrive' }));
    const [{ connectionId }] = h.claimTryAcquire.mock.calls[0] as unknown as [{ connectionId: string }];
    const [created] = h.connCreate.mock.calls[0] as [{ _id: { toString(): string } }];
    expect(created._id.toString()).toBe(connectionId);
    expect(h.claimRelease).not.toHaveBeenCalled();
  });

  it('409s a NEW claim when another connector already holds the lake claim', async () => {
    h.claimTryAcquire.mockResolvedValueOnce({
      acquired: false,
      holder: { kind: 'github', connectionId: 'gh1', claimedAt: new Date() },
    });
    const { res } = makeRes();
    await expect(run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/already connected to a GitHub repository/i),
    });
    expect(h.connCreate).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('re-syncs a same-lake same-folder Drive connection even though a GitHub row also feeds the lake (reuse branch never calls the guard)', async () => {
    // Regression test: the guard used to run before the folder lookup and would 409 every request on
    // a lake that also carries a GitHub row, including a harmless same-folder Re-sync. It now lives
    // only on the NEW-claim branch, so a reuse must reach 202 regardless of what else feeds the lake.
    h.ghConnFindByDataLakeIdAny.mockResolvedValue({ id: 'gh1', targetDataLakeId: 'lake1' });
    h.connFindByDriveFolderId.mockResolvedValue({ id: 'conn1', targetDataLakeId: 'lake1' });
    const { res, status } = makeRes();
    await run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res);

    expect(h.connUpdateCredential).toHaveBeenCalledWith('conn1', orgAOwner, 'enc-refresh', 'u1');
    expect(h.sendToQueue).toHaveBeenCalledWith('queue-url', { connectionId: 'conn1', forceFullWalk: true });
    expect(status).toHaveBeenCalledWith(202);
    expect(h.ghConnFindByDataLakeIdAny).not.toHaveBeenCalled();
    expect(h.claimTryAcquire).not.toHaveBeenCalled();
  });

  it('enforces one connector per lake whatever EnableDataLakeGitHub is set to', () => {
    // The route gates on EnableDataLakes alone, so the GitHub flag (off or on) cannot switch the check
    // above off - with it off the client cannot see the bound repository, so this route is the guard.
    expect(h.gatedFlags).toEqual(['EnableDataLakes']);
  });

  it('409s when the folder is already claimed by a different lake', async () => {
    h.connFindByDriveFolderId.mockResolvedValue({ id: 'other', targetDataLakeId: 'lakeOTHER' });
    const { res, status } = makeRes();
    await run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res);
    expect(status).toHaveBeenCalledWith(409);
    expect(h.connCreate).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('409s when the lake is already connected to a different folder (E11000 on create)', async () => {
    // Second 409 branch: caught off an E11000 string match on the unique targetDataLakeId index -
    // easy to break, so it gets direct coverage.
    h.connCreate.mockRejectedValue(new Error('E11000 duplicate key error'));
    const { res, status } = makeRes();
    await run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res);
    expect(status).toHaveBeenCalledWith(409);
    expect(h.sendToQueue).not.toHaveBeenCalled();
    const [{ connectionId }] = h.claimTryAcquire.mock.calls[0] as unknown as [{ connectionId: string }];
    expect(h.claimRelease).toHaveBeenCalledWith(connectionId);
  });

  it('reuses the same folder+lake connection, refreshes its credential, and re-stamps connectedBy', async () => {
    h.connFindByDriveFolderId.mockResolvedValue({ id: 'conn1', targetDataLakeId: 'lake1' });
    const { res, status } = makeRes();
    await run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res);

    // connectedBy is re-stamped to the re-syncing caller so ingest never runs as a deleted user.
    expect(h.connUpdateCredential).toHaveBeenCalledWith('conn1', orgAOwner, 'enc-refresh', 'u1');
    expect(h.connCreate).not.toHaveBeenCalled();
    // This IS the "Re-sync everything" surface (#2396): reconnecting an existing connection forces a
    // full walk rather than trusting its (possibly stale, possibly absent) syncCursor.
    expect(h.sendToQueue).toHaveBeenCalledWith('queue-url', { connectionId: 'conn1', forceFullWalk: true });
    expect(status).toHaveBeenCalledWith(202);
  });

  it('409s a reconnect while the folder disconnect purge is still queued, without re-enabling it', async () => {
    h.connFindByDriveFolderId.mockResolvedValue({
      id: 'conn1',
      targetDataLakeId: 'lake1',
      disconnectRequestedAt: new Date(),
    });
    const { res, status, json } = makeRes();
    await run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res);

    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({ error: expect.stringMatching(/still being disconnected/) });
    expect(h.connUpdateCredential).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('409s (not a false 202) when the reuse-branch credential update matches nothing', async () => {
    // updateCredential is org-scoped; a null return means the folder's connection belongs to another
    // org. The route must not report success for a write that changed nothing.
    h.connFindByDriveFolderId.mockResolvedValue({ id: 'conn1', targetDataLakeId: 'lake1' });
    h.connUpdateCredential.mockResolvedValue(null);
    const { res, status } = makeRes();
    await run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res);

    expect(status).toHaveBeenCalledWith(409);
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('releases the global folder claim it just took when the ingest enqueue fails', async () => {
    // The row holds the GLOBAL driveFolderId claim; a stranded one locks the folder out for every
    // org (a disabled row still populates the unique index), so a failed enqueue must hard-delete it.
    h.sendToQueue.mockRejectedValue(new Error('queue unavailable'));
    const { res, status } = makeRes();
    await expect(run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res)).rejects.toThrow(
      /could not queue/i
    );

    expect(h.connRelease).toHaveBeenCalledWith('conn1', orgAOwner);
    expect(status).not.toHaveBeenCalledWith(202);
  });

  it('does not delete a pre-existing connection when a re-sync enqueue fails', async () => {
    // The reuse branch did not take the claim - tearing down a working connection over a missed
    // re-sync would be worse than the missed ingest (the resync poll re-enqueues it).
    h.connFindByDriveFolderId.mockResolvedValue({ id: 'conn1', targetDataLakeId: 'lake1' });
    h.sendToQueue.mockRejectedValue(new Error('queue unavailable'));
    const { res, status } = makeRes();
    await expect(run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res)).rejects.toThrow(
      /could not queue/i
    );

    expect(h.connRelease).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalledWith(202);
  });

  it('still fails the request when the claim release itself fails', async () => {
    h.sendToQueue.mockRejectedValue(new Error('queue unavailable'));
    h.connRelease.mockRejectedValue(new Error('mongo down'));
    const { res, status } = makeRes();
    await expect(run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res)).rejects.toThrow(
      /could not queue/i
    );
    expect(status).not.toHaveBeenCalledWith(202);
  });

  it('does not leak the underlying enqueue error to the caller', async () => {
    // An SQS/IAM failure message carries queue urls and account ids - it is log-only.
    h.sendToQueue.mockRejectedValue(new Error('AccessDenied for arn:aws:sqs:us-east-2:secret'));
    const { res } = makeRes();
    await expect(run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res)).rejects.toThrow(
      /^Could not queue the Google Drive ingest\. Please try again\.$/
    );
  });

  it('clears the lake pending connector after a new claim is queued', async () => {
    const { res, status } = makeRes();
    await run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res);

    expect(h.dlClearPendingConnector).toHaveBeenCalledWith('lake1');
    expect(status).toHaveBeenCalledWith(202);
  });

  it('clears the lake pending connector after a same-folder reconnect is queued', async () => {
    h.connFindByDriveFolderId.mockResolvedValue({ id: 'conn1', targetDataLakeId: 'lake1' });
    const { res, status } = makeRes();
    await run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res);

    expect(h.dlClearPendingConnector).toHaveBeenCalledWith('lake1');
    expect(status).toHaveBeenCalledWith(202);
  });

  it('keeps the pending connector when the ingest enqueue fails', async () => {
    h.sendToQueue.mockRejectedValue(new Error('queue unavailable'));
    const { res } = makeRes();
    await expect(run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res)).rejects.toThrow(
      /could not queue/i
    );
    expect(h.dlClearPendingConnector).not.toHaveBeenCalled();
  });

  it('still answers 202 when clearing the pending connector rejects (best-effort, logged)', async () => {
    h.dlClearPendingConnector.mockRejectedValue(new Error('mongo down'));
    const req = makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID });
    const { res, status } = makeRes();
    await run(req, res);

    expect(status).toHaveBeenCalledWith(202);
    expect((req as unknown as { logger: { warn: unknown } }).logger.warn).toHaveBeenCalled();
  });

  it('rejects an invalid Drive folder id before any lookup', async () => {
    const { res } = makeRes();
    await expect(run(makeReq({ dataLakeId: 'lake1', driveFolderId: 'bad id!' }), res)).rejects.toThrow(
      /valid drive folder id/i
    );
    expect(h.dlFindById).not.toHaveBeenCalled();
  });

  it('refuses to connect a folder to a curated lake, before any Drive call', async () => {
    h.dlFindById.mockResolvedValue({ id: 'lake1', organizationId: 'orgA', status: 'active', origin: 'curated' });
    const { res } = makeRes();
    await expect(run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res)).rejects.toThrow(/curated/i);

    // Refused before the credential capture, so a rejected connect costs no Drive calls.
    expect(h.getValidUserDriveAccessToken).not.toHaveBeenCalled();
    expect(h.getFolderAccess).not.toHaveBeenCalled();
    expect(h.connCreate).not.toHaveBeenCalled();
  });

  it('refuses to connect a folder to a lake with no origin stored, before any Drive call', async () => {
    h.dlFindById.mockResolvedValue({ id: 'lake1', organizationId: 'orgA', status: 'active' });
    const { res } = makeRes();
    await expect(run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res)).rejects.toThrow(/curated/i);

    // Fails closed, same as the curated case above: only an explicit 'connector-fed' passes.
    expect(h.getValidUserDriveAccessToken).not.toHaveBeenCalled();
    expect(h.getFolderAccess).not.toHaveBeenCalled();
    expect(h.connCreate).not.toHaveBeenCalled();
  });

  it('connects a folder to a connector-fed lake', async () => {
    h.dlFindById.mockResolvedValue({
      id: 'lake1',
      organizationId: 'orgA',
      status: 'active',
      origin: 'connector-fed',
    });
    // clearAllMocks() only clears call history, not implementations - a prior test's
    // sendToQueue rejection would otherwise leak in since this runs after those cases.
    h.sendToQueue.mockResolvedValue(undefined);
    const { res } = makeRes();
    await run(makeReq({ dataLakeId: 'lake1', driveFolderId: FOLDER_ID }), res);

    expect(h.getFolderAccess).toHaveBeenCalled();
  });
});
