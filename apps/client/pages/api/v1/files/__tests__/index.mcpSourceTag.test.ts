// @vitest-environment node
/** POST /api/v1/files tags an MCP credential's upload `source:mcp`, unless the tag would join one of the owner's lakes. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

const m = vi.hoisted(() => ({ presign: vi.fn(), candidates: vi.fn(), changes: vi.fn() }));

vi.mock('@server/middlewares/baseApi', () => ({
  methodNotAllowedHandler: () => () => undefined,
  baseApi: () => {
    type Mw = (req: unknown, res: unknown, next: (err?: unknown) => void) => unknown;
    const used: Mw[] = [];
    const compose =
      (...handlers: Mw[]) =>
      async (req: unknown, res: unknown) => {
        for (const handler of [...used, ...handlers]) {
          let advanced = false;
          let failure: unknown;
          await handler(req, res, err => {
            advanced = true;
            failure = err;
          });
          if (failure) throw failure;
          if (!advanced) return;
        }
      };
    const chain: Record<string, unknown> = {};
    chain.use = (mw: Mw) => {
      used.push(mw);
      return chain;
    };
    chain.get = compose;
    chain.post = compose;
    return chain;
  },
}));
vi.mock('@server/middlewares/perUserRateLimit', () => ({ perUserRateLimit: () => undefined }));
vi.mock('@server/files/createPresignedUpload', () => ({
  createPresignedUpload: m.presign,
  PRESIGNED_UPLOAD_EXPIRES_IN: 900,
}));
vi.mock('@bike4mind/database', () => ({ dataLakeRepository: {}, fabFileRepository: {} }));
vi.mock('@bike4mind/services/dataLakeService/prefixArmMembership', () => ({
  loadPrefixArmCandidateLakes: m.candidates,
  findPrefixArmChanges: m.changes,
}));

import handler from '../index';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const body = { file_name: 'a.md', mime_type: 'text/markdown', file_size: 4 };

async function post(apiKeyInfo?: Record<string, unknown>) {
  const { req, res } = createMocks({ method: 'POST', body, headers: { 'content-type': 'application/json' } });
  Object.assign(req, { user: { id: 'u1' }, logger, ...(apiKeyInfo && { apiKeyInfo }) });
  await (handler as unknown as (q: unknown, s: unknown) => Promise<void>)(req, res);
  return res;
}

beforeEach(() => {
  vi.clearAllMocks();
  m.presign.mockResolvedValue({ url: 'https://storage/x', fileId: 'f1' });
  m.candidates.mockResolvedValue([]);
});

describe('POST /api/v1/files source tag', () => {
  it('tags an MCP credential upload', async () => {
    const res = await post({ keyId: 'k1', exposureCeiling: 'private' });
    expect(res._getStatusCode()).toBe(201);
    expect(m.presign).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tags: [{ name: 'source:mcp', strength: 1 }] })
    );
  });

  it('does not tag a session or a plain API key upload', async () => {
    await post();
    await post({ keyId: 'k1' });
    for (const [, input] of m.presign.mock.calls) expect(input).not.toHaveProperty('tags');
    expect(m.candidates).not.toHaveBeenCalled();
  });

  it('does not tag when the tag would join a lake of the owner', async () => {
    m.candidates.mockResolvedValue([{ id: 'lake-1', fileTagPrefix: 'source:' }]);
    m.changes.mockResolvedValue({ joins: [{ lakeId: 'lake-1' }], leaves: [] });
    await post({ keyId: 'k1', exposureCeiling: 'private' });
    expect(m.changes).toHaveBeenCalledWith(
      { fileOwnerUserId: 'u1', currentTagNames: [], resultingTagNames: ['source:mcp'] },
      expect.anything()
    );
    expect(m.presign.mock.calls[0][1]).not.toHaveProperty('tags');
  });

  it('uploads untagged when the lake check fails', async () => {
    m.candidates.mockRejectedValue(new Error('db down'));
    const res = await post({ keyId: 'k1', exposureCeiling: 'private' });
    expect(res._getStatusCode()).toBe(201);
    expect(m.presign.mock.calls[0][1]).not.toHaveProperty('tags');
    expect(logger.warn).toHaveBeenCalled();
  });
});
