import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { apiResolver } from 'next/dist/server/api-utils/node/api-resolver';
import type { Request, Response } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Served through Next's real API resolver: the behavior under test is Next's, so a fake `res` cannot show it.

const { findByIdMock, uploadMock } = vi.hoisted(() => ({ findByIdMock: vi.fn(), uploadMock: vi.fn() }));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => ({
    put: (h: (req: Request, res: Response) => unknown) => (req: Request, res: Response) => {
      if (!req.headers.authorization) return res.status(401).json({ error: 'Unauthorized' });
      Object.assign(req, { user: { id: 'u1' }, logger: { error: vi.fn() } });
      return h(req, res);
    },
  }),
}));
vi.mock('@bike4mind/database', () => ({ FabFile: { findById: findByIdMock }, adminSettingsRepository: {} }));
vi.mock('@bike4mind/utils', () => ({ getSettingsMap: vi.fn(async () => ({})), getSettingsValue: () => 20 }));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({ getFilesStorage: () => ({ upload: uploadMock }) }));
vi.mock('@bike4mind/server-utils/s3/uploadSizeGate', () => ({ admitLandedUpload: async () => true }));
vi.mock('@bike4mind/server-utils/dataLakes/recomputeStatsForUploadedFile', () => ({
  recomputeStatsForUploadedFile: vi.fn(),
}));

const route = await import('../upload');

describe('PUT /api/files/[id]/upload with `If-None-Match: *`', () => {
  let server: Server;
  let url: string;

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      void apiResolver(
        req,
        res,
        { id: 'ff1' },
        route,
        { previewModeId: '', previewModeEncryptionKey: '', previewModeSigningKey: '' },
        false,
        false
      );
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/files/ff1/upload`;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await new Promise(resolve => server.close(resolve));
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('B4M_SELF_HOST', 'true');
    uploadMock.mockResolvedValue(undefined);
    findByIdMock.mockResolvedValue({
      id: 'ff1',
      userId: 'u1',
      status: 'pending',
      clientUpload: true,
      fileSize: 5,
      filePath: 'uploads/abc.txt',
      mimeType: 'text/plain',
      save: vi.fn(),
    });
  });

  // What uploadFileToUrl sends. Not `fetch`: it adds `Cache-Control: no-cache` to a conditional request,
  // which the browser's XHR does not, and that header alone stops Next answering 304.
  const put = (headers: Record<string, string> = { Authorization: 'Bearer test' }) =>
    new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
      const req = request(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'text/plain', 'Content-Length': '5', 'If-None-Match': '*', ...headers },
      });
      req.on('error', reject);
      req.on('response', res => {
        let body = '';
        res.on('data', chunk => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      });
      req.end('hello');
    });

  it('answers a stored upload with 200, not 304', async () => {
    const response = await put();

    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ ok: true, fabFileId: 'ff1' });
  });

  it('still writes create-only and answers 409 when the object exists', async () => {
    uploadMock.mockRejectedValue(Object.assign(new Error('exists'), { name: 'PreconditionFailed' }));

    const response = await put();

    expect(uploadMock.mock.calls[0][2]).toMatchObject({ IfNoneMatch: '*' });
    expect(response.status).toBe(409);
    expect(JSON.parse(response.body)).toEqual({ error: 'File has already been uploaded' });
  });

  // The client refreshes its session on a 401, so the auth layer's answer has to survive too.
  it('keeps a 401 from the auth layer', async () => {
    const response = await put({});

    expect(response.status).toBe(401);
  });
});
