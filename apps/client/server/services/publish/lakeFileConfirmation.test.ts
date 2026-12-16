import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  createConfirmation: vi.fn(),
  keyExists: vi.fn(),
  assertAccess: vi.fn(),
  isOwner: vi.fn(),
  addFile: vi.fn(),
  memberCtx: vi.fn(),
}));

vi.mock('@bike4mind/database/models/content/McpConfirmationModel', () => ({
  mcpConfirmationRepository: { create: m.createConfirmation },
}));
vi.mock('./publishedPageUrl', () => ({ absolutePublishUrl: (path: string) => `https://app.test${path}` }));
vi.mock('@bike4mind/database/models/auth/UserApiKeyModel', () => ({ UserApiKey: { exists: m.keyExists } }));
vi.mock('@bike4mind/services', () => ({
  dataLakeService: { assertLakeAccessWithGrants: m.assertAccess, isEffectiveOwner: m.isOwner },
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
  m.addFile.mockResolvedValue({ lake: { id: LAKE }, fileId: FILE, result: { fileCount: 2, totalSizeBytes: 9 } });
});

describe('gateMcpKeyLakeAdd', () => {
  it('lets an add to a private lake of the owner through', async () => {
    await expect(gate()).resolves.toBeUndefined();
    expect(m.isOwner).toHaveBeenCalledWith(lake(), { userId: OWNER }, []);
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
      frozen: { params: { lakeId: LAKE, fileId: FILE } },
      summary: { title: 'Research', to: 'public' },
    });
  });

  it('refuses a connector on a shared lake, freezing nothing', async () => {
    m.keyExists.mockResolvedValue(null);
    m.assertAccess.mockResolvedValue({ lake: lake({ organizationId: 'org-1' }), grants: [] });
    await expect(gate()).rejects.toMatchObject({ statusCode: 403, message: CONNECTOR_SHARED_LAKE_ADD_REFUSED });
    expect(m.createConfirmation).not.toHaveBeenCalled();
  });

  it('a malformed file id on a shared lake is a 404', async () => {
    m.assertAccess.mockResolvedValue({ lake: lake({ isPublic: true }), grants: [] });
    await expect(gate({ rawFileId: 'nope' })).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('replayLakeFileConfirmation', () => {
  it('re-checks ownership, then adds as the key', async () => {
    const result = await replayLakeFileConfirmation(
      { id: OWNER },
      { lakeId: LAKE, fileId: FILE },
      { keyId: KEY },
      logger
    );
    expect(m.addFile).toHaveBeenCalledWith(
      expect.objectContaining({
        lakeIdOrSlug: LAKE,
        actor: expect.objectContaining({ auditPrincipal: { kind: 'api_key', keyId: KEY } }),
      })
    );
    expect(result).toEqual({ lake_id: LAKE, file_id: FILE, file_count: 2, total_size_bytes: 9 });
  });

  it('adds nothing when the lake changed hands since the key asked', async () => {
    m.isOwner.mockReturnValue(false);
    await expect(
      replayLakeFileConfirmation({ id: OWNER }, { lakeId: LAKE, fileId: FILE }, { keyId: KEY }, logger)
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(m.addFile).not.toHaveBeenCalled();
  });
});
