import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IUserDocument } from '@bike4mind/common';
import type { addFileToWritableLake } from '@server/dataLakes/lakeMembershipWrite';

const m = vi.hoisted(() => ({
  createConfirmation: vi.fn(),
  keyExists: vi.fn(),
  assertAccess: vi.fn(),
  isOwner: vi.fn(),
  addFile: vi.fn(),
  writeMembership: vi.fn(),
  memberCtx: vi.fn(),
  findFile: vi.fn(),
  findRemoval: vi.fn(),
  ownerIds: vi.fn(),
  featureOn: vi.fn(),
  assertWritable: vi.fn(),
}));

vi.mock('@bike4mind/database', () => ({
  fabFileRepository: { findById: m.findFile },
  lakeMembershipRemovalRepository: { findLive: m.findRemoval },
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({ isFeatureEnabled: m.featureOn }));

vi.mock('@bike4mind/database/models/content/McpConfirmationModel', () => ({
  mcpConfirmationRepository: { create: m.createConfirmation },
}));
vi.mock('./publishedPageUrl', () => ({ absolutePublishUrl: (path: string) => `https://app.test${path}` }));
vi.mock('@bike4mind/database/models/auth/UserApiKeyModel', () => ({ UserApiKey: { exists: m.keyExists } }));
vi.mock('@bike4mind/services', () => ({
  dataLakeService: {
    assertLakeAccessWithGrants: m.assertAccess,
    isEffectiveOwner: m.isOwner,
    resolveEffectiveOwnerIds: m.ownerIds,
    assertLakeWritable: m.assertWritable,
  },
}));
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({ toMemberAccessContext: m.memberCtx }));
vi.mock('@server/dataLakes/lakeMembershipWrite', () => ({ addFileToWritableLake: m.addFile, lakeAccessDb: {} }));
vi.mock('@server/dataLakes/lakeConfigAuditPrincipal', () => ({
  lakeConfigAuditPrincipal: (_u: unknown, k: { keyId: string }) => ({ kind: 'api_key', keyId: k.keyId }),
}));

import {
  CONNECTOR_SHARED_LAKE_ADD_REFUSED,
  gateMcpKeyLakeAdd,
  MCP_KEY_LAKE_NOT_OWNED,
  replayLakeFileConfirmation,
} from './lakeFileConfirmation';

const KEY = '64b7f0c2a1b2c3d4e5f60718';
const LAKE = '74b7f0c2a1b2c3d4e5f60719';
const FILE = '84b7f0c2a1b2c3d4e5f6071a';
const OWNER = 'owner-1';
const user = { id: OWNER } as IUserDocument;
const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() } as never;
const ctx = { userId: OWNER } as never;
const lake = (over: Record<string, unknown> = {}) => ({ id: LAKE, name: 'Research', isPublic: false, ...over });
const gate = (over: Record<string, unknown> = {}) =>
  gateMcpKeyLakeAdd({ lakeIdOrSlug: LAKE, rawFileId: FILE, ctx, userId: OWNER, credentialKeyId: KEY, logger, ...over });

beforeEach(() => {
  vi.clearAllMocks();
  m.keyExists.mockResolvedValue({ _id: KEY });
  m.isOwner.mockReturnValue(true);
  m.assertAccess.mockResolvedValue({ lake: lake(), grants: [] });
  m.createConfirmation.mockResolvedValue({ _id: 'conf-1', expiresAt: new Date('2026-12-16T01:00:00Z') });
  m.memberCtx.mockResolvedValue(ctx);
  m.findFile.mockResolvedValue({ id: FILE, userId: OWNER, fileName: 'contract.pdf' });
  m.findRemoval.mockResolvedValue(null);
  m.ownerIds.mockReturnValue([OWNER]);
  m.featureOn.mockResolvedValue(true);
  m.addFile.mockImplementation(async ({ checkLake }: Parameters<typeof addFileToWritableLake>[0]) => {
    const { lake, grants } = await m.assertAccess();
    checkLake?.(lake, grants);
    m.writeMembership();
    return { lake: { id: LAKE }, fileId: FILE, result: { fileCount: 2, totalSizeBytes: 9 } };
  });
});

describe('gateMcpKeyLakeAdd', () => {
  it('lets an add to a private lake of the owner through', async () => {
    const checkLake = await gate();
    expect(() => checkLake(lake() as never, [])).not.toThrow();
    expect(m.isOwner).toHaveBeenCalledWith(lake(), { userId: OWNER }, []);
    expect(m.createConfirmation).not.toHaveBeenCalled();
  });

  it('rechecks private eligibility when the membership is written', async () => {
    const checkLake = await gate();
    expect(() => checkLake(lake({ organizationId: 'org-1' }) as never, [])).toThrow(/request the add again/i);

    m.isOwner.mockReturnValue(false);
    expect(() => checkLake(lake() as never, [])).toThrow(MCP_KEY_LAKE_NOT_OWNED);
    expect(m.createConfirmation).not.toHaveBeenCalled();
  });

  it('refuses a lake the owner of the key does not own, even one they manage', async () => {
    m.isOwner.mockReturnValue(false);
    await expect(gate()).rejects.toMatchObject({ statusCode: 403, message: MCP_KEY_LAKE_NOT_OWNED });
    expect(m.createConfirmation).not.toHaveBeenCalled();
  });

  it('freezes an add to a lake others read and throws the 202', async () => {
    m.assertAccess.mockResolvedValue({ lake: lake({ isPublic: true }), grants: [] });
    await expect(gate()).rejects.toMatchObject({
      statusCode: 202,
      additionalInfo: expect.objectContaining({ confirmation_id: 'conf-1' }),
    });
    expect(m.createConfirmation).toHaveBeenCalledWith({
      userId: OWNER,
      credentialKeyId: KEY,
      operation: 'addDataLakeFile',
      publicId: null,
      frozen: { params: { lakeId: LAKE, fileId: FILE, audience: expect.any(String) } },
      summary: { title: 'Research', subject: 'contract.pdf', to: 'public' },
    });
  });

  it.each([
    ['missing', null],
    ['deleted', { id: FILE, userId: OWNER, fileName: 'a.pdf', deletedAt: new Date() }],
    ['foreign', { id: FILE, userId: 'stranger', fileName: 'a.pdf' }],
  ])('a %s file on a shared lake is a 404, parking nothing', async (_label, file) => {
    m.assertAccess.mockResolvedValue({ lake: lake({ isPublic: true }), grants: [] });
    m.findFile.mockResolvedValue(file);
    await expect(gate()).rejects.toMatchObject({ statusCode: 404 });
    expect(m.createConfirmation).not.toHaveBeenCalled();
  });

  it("parks a co-owner's file, and a foreign file this lake held minutes ago (a restore)", async () => {
    m.assertAccess.mockResolvedValue({ lake: lake({ isPublic: true }), grants: [] });
    m.ownerIds.mockReturnValue([OWNER, 'co-owner']);
    m.findFile.mockResolvedValue({ id: FILE, userId: 'co-owner', fileName: 'b.pdf' });
    await expect(gate()).rejects.toMatchObject({ statusCode: 202 });
    m.findFile.mockResolvedValue({ id: FILE, userId: 'stranger', fileName: 'c.pdf' });
    m.findRemoval.mockResolvedValue({ _id: 'removal-1' });
    await expect(gate()).rejects.toMatchObject({ statusCode: 202 });
    expect(m.findRemoval).toHaveBeenCalledWith(LAKE, FILE);
    expect(m.createConfirmation).toHaveBeenCalledTimes(2);
  });

  it('refuses a connector on a shared lake, freezing nothing', async () => {
    m.keyExists.mockResolvedValue(null);
    m.assertAccess.mockResolvedValue({ lake: lake({ organizationId: 'org-1' }), grants: [] });
    await expect(gate()).rejects.toMatchObject({ statusCode: 403, message: CONNECTOR_SHARED_LAKE_ADD_REFUSED });
    expect(m.createConfirmation).not.toHaveBeenCalled();
  });

  it("gives a read-only lake the direct add's error, parking nothing", async () => {
    m.assertAccess.mockResolvedValue({ lake: lake({ isPublic: true }), grants: [] });
    m.assertWritable.mockImplementationOnce(() => {
      throw Object.assign(new Error('This data lake is built into the platform and is read-only'), {
        statusCode: 400,
      });
    });
    await expect(gate()).rejects.toMatchObject({ statusCode: 400 });
    expect(m.assertWritable).toHaveBeenCalledWith(lake({ isPublic: true }));
    expect(m.findFile).not.toHaveBeenCalled();
    expect(m.createConfirmation).not.toHaveBeenCalled();
  });

  it('a malformed file id on a shared lake is a 404', async () => {
    m.assertAccess.mockResolvedValue({ lake: lake({ isPublic: true }), grants: [] });
    await expect(gate({ rawFileId: 'nope' })).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('replayLakeFileConfirmation', () => {
  const orgLake = lake({ organizationId: 'org-1' });
  const park = async (approvedLake = orgLake, approvedGrants: object[] = []) => {
    m.assertAccess.mockResolvedValue({ lake: approvedLake, grants: approvedGrants });
    await expect(gate()).rejects.toMatchObject({ statusCode: 202 });
    return m.createConfirmation.mock.lastCall?.[0].frozen.params as Record<string, unknown>;
  };
  const replay = (params: Record<string, unknown>) => replayLakeFileConfirmation(user, params, { keyId: KEY }, logger);

  it('re-checks ownership and the approved audience, then adds as the key', async () => {
    const first = { principalType: 'user', principalId: 'alice', role: 'reader' };
    const second = { principalType: 'user', principalId: 'jules', role: 'reader' };
    const params = await park(orgLake, [first, second]);
    m.assertAccess.mockResolvedValue({ lake: { ...orgLake, name: 'Renamed' }, grants: [second, first] });

    await expect(replay(params)).resolves.toEqual({
      lake_id: LAKE,
      file_id: FILE,
      file_count: 2,
      total_size_bytes: 9,
    });
    expect(m.addFile).toHaveBeenCalledWith(
      expect.objectContaining({
        lakeIdOrSlug: LAKE,
        actor: expect.objectContaining({ auditPrincipal: { kind: 'api_key', keyId: KEY } }),
      })
    );
    expect(m.writeMembership).toHaveBeenCalledOnce();
  });

  it.each([
    ['public visibility', lake({ organizationId: 'org-1', isPublic: true }), []],
    ['a different organization', lake({ organizationId: 'org-2' }), []],
    ['an additional grant', orgLake, [{ principalType: 'user', principalId: 'jules', role: 'reader' }]],
  ])('makes an approval stale if the current audience has %s', async (_label, currentLake, grants) => {
    const params = await park();
    m.assertAccess.mockResolvedValue({ lake: currentLake, grants });

    await expect(replay(params)).rejects.toMatchObject({
      statusCode: 409,
      additionalInfo: { errorCode: 'confirmation_stale' },
    });
    expect(m.writeMembership).not.toHaveBeenCalled();
  });

  it('refuses a pending add without an audience snapshot', async () => {
    await expect(replay({ lakeId: LAKE, fileId: FILE })).rejects.toMatchObject({
      statusCode: 409,
      additionalInfo: { errorCode: 'confirmation_stale' },
    });
    expect(m.addFile).not.toHaveBeenCalled();
  });

  it('adds nothing when data lakes were turned off since the key asked', async () => {
    m.featureOn.mockResolvedValue(false);
    await expect(replay({ lakeId: LAKE, fileId: FILE })).rejects.toMatchObject({ statusCode: 404 });
    expect(m.addFile).not.toHaveBeenCalled();
  });

  it('adds nothing when the lake changed hands since the key asked', async () => {
    const params = await park();
    m.isOwner.mockReturnValue(false);
    await expect(replay(params)).rejects.toMatchObject({ statusCode: 403 });
    expect(m.writeMembership).not.toHaveBeenCalled();
  });
});
