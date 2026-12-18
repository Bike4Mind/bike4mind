import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ApiKeyScope } from '@bike4mind/common';
import { NotFoundError } from '@bike4mind/server-utils/utils/errors';

const m = vi.hoisted(() => ({ load: vi.fn(), download: vi.fn() }));

vi.mock('@bike4mind/server-utils/files/loadAccessibleFabFile', () => ({
  loadAccessibleFabFile: (...a: unknown[]) => m.load(...a),
}));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getFilesStorage: () => ({ download: m.download }),
}));

import { buildPublishFileSourceResolver } from './resolvePublishFileSource';

const FILE_ID = '0123456789abcdef01234567';
const jwtReq = { user: { id: 'u1' }, logger: { info: vi.fn() } } as never;
const keyReq = (scopes: string[]) =>
  ({ user: { id: 'u1' }, logger: { info: vi.fn() }, apiKeyInfo: { keyId: 'k1', scopes } }) as never;
const clean = { filePath: 'uploads/u1/logo.png', mimeType: 'image/png', fileSize: 4, moderationStatus: 'clean' };

const failure = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e as Error & { statusCode: number; additionalInfo?: Record<string, unknown> }
  );

beforeEach(() => {
  m.load.mockReset().mockResolvedValue(clean);
  m.download.mockReset().mockResolvedValue(Buffer.from('PNG!'));
});

describe('buildPublishFileSourceResolver', () => {
  it('returns size and MIME, and reads the bytes from files storage at the file path', async () => {
    const src = await buildPublishFileSourceResolver(jwtReq)(FILE_ID);
    expect(src).toMatchObject({ mimeType: 'image/png', size: 4 });
    expect(m.download).not.toHaveBeenCalled();
    expect((await src.read()).toString()).toBe('PNG!');
    expect(m.download).toHaveBeenCalledWith('uploads/u1/logo.png');
    expect(m.load).toHaveBeenCalledWith(jwtReq, FILE_ID);
  });

  it('refuses an API key without files:read (403) before loading the file', async () => {
    const err = await failure(buildPublishFileSourceResolver(keyReq([ApiKeyScope.ARTIFACTS_PUBLISH]))(FILE_ID));
    expect(err?.statusCode).toBe(403);
    expect(err?.additionalInfo).toMatchObject({
      errorCode: 'file_source_scope_required',
      required_scopes: [ApiKeyScope.READ_FILES],
    });
    expect(m.load).not.toHaveBeenCalled();
  });

  it('admits an API key holding files:read', async () => {
    const resolve = buildPublishFileSourceResolver(keyReq([ApiKeyScope.ARTIFACTS_PUBLISH, ApiKeyScope.READ_FILES]));
    await expect(resolve(FILE_ID)).resolves.toMatchObject({ size: 4 });
  });

  it.each([
    ['a file the caller cannot read', () => m.load.mockRejectedValue(new NotFoundError('Fabfile not found')), FILE_ID],
    ['a malformed id', () => undefined, 'not-an-id'],
  ])('answers 404 file_source_not_found for %s', async (_label, arrange, id) => {
    arrange();
    const err = await failure(buildPublishFileSourceResolver(jwtReq)(id));
    expect(err?.statusCode).toBe(404);
    expect(err?.additionalInfo?.errorCode).toBe('file_source_not_found');
  });

  it.each([
    ['pending', 409, 'file_source_not_ready'],
    ['scanning', 409, 'file_source_not_ready'],
    [undefined, 409, 'file_source_not_ready'],
    ['blocked', 422, 'file_source_blocked'],
  ])('refuses a file with moderation status %s (%i %s)', async (moderationStatus, status, code) => {
    m.load.mockResolvedValue({ ...clean, moderationStatus });
    const err = await failure(buildPublishFileSourceResolver(jwtReq)(FILE_ID));
    expect(err?.statusCode).toBe(status);
    expect(err?.additionalInfo?.errorCode).toBe(code);
  });

  it('passes through an unexpected load failure', async () => {
    m.load.mockRejectedValue(new Error('db down'));
    await expect(buildPublishFileSourceResolver(jwtReq)(FILE_ID)).rejects.toThrow('db down');
  });
});
