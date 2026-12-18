import { afterEach, describe, it, expect, beforeEach, vi } from 'vitest';
const browserSigner = vi.hoisted(() => vi.fn(async () => 'https://objects.example.invalid/file'));
import type { NextApiResponse } from 'next';
import { ApiKeyScope } from '@bike4mind/common';

// Evaluated once at import - not reset in beforeEach - so it captures the options this module's
// top-level baseApi(...) call was made with.
const h = vi.hoisted(() => ({ baseApiOptions: undefined as unknown }));

// baseApi wraps the handler; mock it as a pass-through so the test drives the handler directly,
// capturing the options it was called with for the scope-gate test below.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    h.baseApiOptions = options;
    return { get: (handler: unknown) => handler };
  },
}));

const listFabFiles = vi.fn();
const generateSignedUrl = vi.fn();
const recordLakeAccessEvent = vi.fn();
vi.mock('@bike4mind/services/fabFileService/list', () => ({
  listFabFiles: (...args: unknown[]) => listFabFiles(...args),
}));
vi.mock('@bike4mind/services/fabFileService/get', () => ({
  generateSignedUrl: (...args: unknown[]) => generateSignedUrl(...args),
}));
vi.mock('@bike4mind/services/dataLakeService/recordLakeAccessEvent', () => ({
  recordLakeAccessEvent: (...args: unknown[]) => recordLakeAccessEvent(...args),
}));

const findAllInIds = vi.fn();
vi.mock('@bike4mind/database/models/content/FabFileModel', () => ({
  fabFileRepository: { findAllInIds: (...args: unknown[]) => findAllInIds(...args) },
}));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({ userRepository: {} }));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/database/models/ai/LakeAccessEventModel', () => ({ lakeAccessEventRepository: {} }));

const resolveAccessibleLakes = vi.fn();
const grantingLakes = vi.fn();
const adminBypassLakeIds = vi.fn();
vi.mock('@bike4mind/server-utils/dataLakes/index', () => ({
  adminBypassLakeIds: (...args: unknown[]) => adminBypassLakeIds(...args),
  resolveAccessibleLakes: (...args: unknown[]) => resolveAccessibleLakes(...args),
  grantingLakes: (...args: unknown[]) => grantingLakes(...args),
}));
vi.mock('@bike4mind/server-utils/dataLakes/resolveAuditPrincipal', () => ({
  resolveAuditPrincipal: (user: { id: string }) => ({ principalKind: 'user', principalId: user.id }),
}));

vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getFilesStorage: () => ({ getSignedUrl: browserSigner }),
}));

import handlerImpl from '../byIds';
const handler = handlerImpl as unknown as (req: unknown, res: NextApiResponse) => Promise<unknown>;

const hexId = (seed: string) => seed.repeat(24).slice(0, 24);
const OWNED_ID = hexId('a');
const LAKE_ID = hexId('b');
const DELETED_ID = hexId('c');
const UNKNOWN_ID = hexId('d');

function makeRes() {
  let jsonBody: unknown;
  const res = {
    statusCode: 200,
    status(this: { statusCode: number }, code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      jsonBody = body;
      return this;
    },
  } as unknown as NextApiResponse & { statusCode: number };
  return { res, getJson: () => jsonBody };
}

const makeReq = (ids: string[], apiKeyInfo?: { scopes: ApiKeyScope[] }) => ({
  query: { ids },
  user: { id: 'u1' },
  logger: { warn: vi.fn(), error: vi.fn() },
  apiKeyInfo,
});

describe('GET /api/files/byIds', () => {
  it.each([undefined, '', '   ', 'https://objects.example.invalid'])(
    'uses request-local browser signing for collection responses',
    async endpoint => {
      vi.stubEnv('S3_PRESIGN_ENDPOINT', endpoint);
      const { res } = makeRes();
      await handler(makeReq([OWNED_ID]), res);
      const adapter = listFabFiles.mock.calls[0][2] as {
        storage: {
          generateSignedUrl: (path: string, expiry: number) => Promise<string | null>;
        };
      };
      await adapter.storage.generateSignedUrl('owned/report.txt', 600);
      expect(browserSigner).toHaveBeenLastCalledWith('owned/report.txt', 'get', {
        expiresIn: 600,
        audience: 'browser',
      });
    }
  );

  beforeEach(() => {
    vi.clearAllMocks();
    listFabFiles.mockResolvedValue([{ id: OWNED_ID }]);
    resolveAccessibleLakes.mockResolvedValue([]);
    findAllInIds.mockResolvedValue([]);
    generateSignedUrl.mockImplementation(async (file: { id: string }) => ({ ...file, fileUrl: 'signed-url' }));
    recordLakeAccessEvent.mockResolvedValue(undefined);
    adminBypassLakeIds.mockResolvedValue([]);
  });

  it('re-admits ACL-dropped lake files via one lake resolution and one batched lookup', async () => {
    resolveAccessibleLakes.mockResolvedValue([{ id: 'lake-1' }]);
    const lakeFile = { id: LAKE_ID, tags: [{ name: 'datalake:lake-1' }] };
    const deletedFile = { id: DELETED_ID, deletedAt: new Date(), tags: [{ name: 'datalake:lake-1' }] };
    findAllInIds.mockResolvedValue([lakeFile, deletedFile]);
    grantingLakes.mockReturnValue([{ id: 'lake-1' }]);

    const { res, getJson } = makeRes();
    await handler(makeReq([OWNED_ID, LAKE_ID, DELETED_ID, UNKNOWN_ID]), res);

    // One lake resolution and one $in query for ALL the ACL misses - never per-id work.
    expect(resolveAccessibleLakes).toHaveBeenCalledTimes(1);
    expect(findAllInIds).toHaveBeenCalledTimes(1);
    expect(findAllInIds).toHaveBeenCalledWith([LAKE_ID, DELETED_ID, UNKNOWN_ID]);

    const body = getJson() as Array<{ id: string; fileUrl?: string }>;
    expect(body.map(f => f.id)).toEqual([OWNED_ID, LAKE_ID]); // deleted candidate filtered out
    expect(body.find(f => f.id === LAKE_ID)?.fileUrl).toBe('signed-url');
  });

  describe('data-lake read scope', () => {
    beforeEach(() => {
      resolveAccessibleLakes.mockResolvedValue([{ id: 'lake-1' }]);
      findAllInIds.mockResolvedValue([{ id: LAKE_ID, tags: [{ name: 'datalake:lake-1' }] }]);
      grantingLakes.mockReturnValue([{ id: 'lake-1' }]);
    });

    it('keeps the ACL-dropped lake file out for a files:read-only key, and never resolves its lakes', async () => {
      const { res, getJson } = makeRes();
      await handler(makeReq([OWNED_ID, LAKE_ID], { scopes: [ApiKeyScope.READ_FILES] }), res);

      expect(resolveAccessibleLakes).not.toHaveBeenCalled();
      expect(findAllInIds).not.toHaveBeenCalled();
      expect((getJson() as Array<{ id: string }>).map(f => f.id)).toEqual([OWNED_ID]);
    });

    it('re-admits the lake file for a key holding datalake:read', async () => {
      const { res, getJson } = makeRes();
      await handler(makeReq([OWNED_ID, LAKE_ID], { scopes: [ApiKeyScope.READ_FILES, ApiKeyScope.DATALAKE_READ] }), res);

      expect((getJson() as Array<{ id: string }>).map(f => f.id)).toEqual([OWNED_ID, LAKE_ID]);
    });

    it('re-admits the lake file for a JWT/browser caller (no apiKeyInfo)', async () => {
      const { res, getJson } = makeRes();
      await handler(makeReq([OWNED_ID, LAKE_ID]), res);

      expect((getJson() as Array<{ id: string }>).map(f => f.id)).toEqual([OWNED_ID, LAKE_ID]);
    });
  });

  // The byIds twin of the single-file fallback in files/[id]/index.ts - same surface, batched.
  describe('access-event audit', () => {
    it('records one batched event covering every lake-granted file, attributed to the union of grantors', async () => {
      resolveAccessibleLakes.mockResolvedValue([{ id: 'lake-1' }, { id: 'lake-2' }]);
      const fileA = { id: LAKE_ID, tags: [{ name: 'datalake:lake-1' }] };
      const fileB = { id: DELETED_ID, tags: [{ name: 'datalake:lake-2' }] }; // reusing a hex id as a second file
      findAllInIds.mockResolvedValue([fileA, fileB]);
      grantingLakes.mockImplementation((_lakes: unknown, tagNames: string[]) =>
        tagNames.includes('datalake:lake-1') ? [{ id: 'lake-1' }] : [{ id: 'lake-2' }]
      );

      await handler(makeReq([OWNED_ID, LAKE_ID, DELETED_ID]), makeRes().res);

      expect(recordLakeAccessEvent).toHaveBeenCalledWith(
        {},
        expect.objectContaining({
          principalKind: 'user',
          principalId: 'u1',
          resolvedLakeIds: expect.arrayContaining(['lake-1', 'lake-2']),
          fileIds: [LAKE_ID, DELETED_ID],
          surface: 'data-lake-file-fallback',
        }),
        expect.anything(),
        expect.anything()
      );
    });

    const arrangeLakeFile = () => {
      resolveAccessibleLakes.mockResolvedValue([{ id: 'lake-1' }]);
      findAllInIds.mockResolvedValue([{ id: LAKE_ID, tags: [{ name: 'datalake:lake-1' }] }]);
      grantingLakes.mockReturnValue([{ id: 'lake-1' }]);
    };

    it('leaves the marker off a member read', async () => {
      arrangeLakeFile();
      await handler(makeReq([OWNED_ID, LAKE_ID]), makeRes().res);
      expect(recordLakeAccessEvent.mock.calls[0][1]).not.toHaveProperty('adminBypassLakeIds');
    });

    it('marks bypass-only lakes on the audit write', async () => {
      arrangeLakeFile();
      adminBypassLakeIds.mockResolvedValue(['lake-1']);
      await handler(makeReq([OWNED_ID, LAKE_ID]), makeRes().res);
      expect(adminBypassLakeIds).toHaveBeenCalledWith(expect.anything(), ['lake-1']);
      expect(recordLakeAccessEvent.mock.calls[0][1]).toMatchObject({ adminBypassLakeIds: ['lake-1'] });
    });

    it('returns no partial owned-file result when lake classification is incomplete', async () => {
      arrangeLakeFile();
      adminBypassLakeIds.mockRejectedValue(new Error('classification unavailable'));
      const { res, getJson } = makeRes();
      await expect(handler(makeReq([OWNED_ID, LAKE_ID]), res)).rejects.toThrow('classification unavailable');
      expect(recordLakeAccessEvent).not.toHaveBeenCalled();
      expect(getJson()).toBeUndefined();
    });

    it('fails the request when the audit write rejects', async () => {
      arrangeLakeFile();
      adminBypassLakeIds.mockResolvedValue(['lake-1']);
      recordLakeAccessEvent.mockRejectedValueOnce(new Error('mongo blip'));
      const { res, getJson } = makeRes();
      await expect(handler(makeReq([OWNED_ID, LAKE_ID]), res)).rejects.toThrow('mongo blip');
      expect(getJson()).toBeUndefined();
    });

    it('does not record when no candidate is actually granted by any lake', async () => {
      resolveAccessibleLakes.mockResolvedValue([{ id: 'lake-1' }]);
      findAllInIds.mockResolvedValue([{ id: LAKE_ID, tags: [] }]);
      grantingLakes.mockReturnValue([]);

      await handler(makeReq([OWNED_ID, LAKE_ID]), makeRes().res);

      expect(recordLakeAccessEvent).not.toHaveBeenCalled();
    });

    it('does not record when there are no ACL-dropped candidates at all', async () => {
      await handler(makeReq([OWNED_ID]), makeRes().res);

      expect(recordLakeAccessEvent).not.toHaveBeenCalled();
    });
  });

  it('skips the fallback entirely when the misses are not valid ObjectIds', async () => {
    const { res, getJson } = makeRes();
    await handler(makeReq([OWNED_ID, 'not-an-objectid', 'datalake:sneaky']), res);

    expect(resolveAccessibleLakes).not.toHaveBeenCalled();
    expect(findAllInIds).not.toHaveBeenCalled();
    expect((getJson() as Array<{ id: string }>).map(f => f.id)).toEqual([OWNED_ID]);
  });

  it('skips the candidate lookup when the caller has no accessible lakes', async () => {
    const { res, getJson } = makeRes();
    await handler(makeReq([OWNED_ID, UNKNOWN_ID]), res);

    expect(resolveAccessibleLakes).toHaveBeenCalledTimes(1);
    expect(findAllInIds).not.toHaveBeenCalled();
    expect((getJson() as Array<{ id: string }>).map(f => f.id)).toEqual([OWNED_ID]);
  });

  describe('ids query shapes', () => {
    const idsPassedToAcl = () => (listFabFiles.mock.calls[0][1] as { ids: string[] }).ids;

    it('treats a lone ?ids=<id> as a one-element list, not one id per character', async () => {
      const { res, getJson } = makeRes();
      await handler({ ...makeReq([]), query: { ids: OWNED_ID } }, res);

      expect(idsPassedToAcl()).toEqual([OWNED_ID]);
      expect((getJson() as Array<{ id: string }>).map(f => f.id)).toEqual([OWNED_ID]);
    });

    it.each([
      ['ids[]', { 'ids[]': [OWNED_ID, LAKE_ID] }],
      ['ids[0]', { 'ids[0]': OWNED_ID, 'ids[1]': LAKE_ID }],
      ['repeated ids', { ids: [OWNED_ID, LAKE_ID] }],
    ])('normalizes the %s form to the same list', async (_label, query) => {
      await handler({ ...makeReq([]), query }, makeRes().res);

      expect(idsPassedToAcl()).toEqual([OWNED_ID, LAKE_ID]);
    });

    it('treats a missing ids param as an empty list', async () => {
      await handler({ ...makeReq([]), query: {} }, makeRes().res);

      expect(idsPassedToAcl()).toEqual([]);
    });
  });

  it('rejects an id list over the cap before doing any work', async () => {
    const ids = Array.from({ length: 501 }, (_, i) => hexId(String(i % 10)));
    const { res } = makeRes();
    await handler(makeReq(ids), res);

    expect(res.statusCode).toBe(400);
    expect(listFabFiles).not.toHaveBeenCalled();
    expect(resolveAccessibleLakes).not.toHaveBeenCalled();
  });

  it('requires files:read at the baseApi route gate', () => {
    expect(h.baseApiOptions).toEqual({ requiredScopes: ['files:read'] });
  });
});

afterEach(() => vi.unstubAllEnvs());
