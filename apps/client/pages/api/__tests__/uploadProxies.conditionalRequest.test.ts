import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { apiResolver } from 'next/dist/server/api-utils/node/api-resolver';
import type { Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Served through Next's real API resolver: the behavior under test is Next's, so a fake `res` cannot show it.

const { findByIdMock, uploadMock } = vi.hoisted(() => ({ findByIdMock: vi.fn(), uploadMock: vi.fn() }));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    type Handler = (req: Request, res: Response) => unknown;
    let putHandler: Handler;
    const route = Object.assign(
      (req: Request, res: Response) => {
        if (!req.headers.authorization) return res.status(401).json({ error: 'Unauthorized' });
        Object.assign(req, { user: { id: 'u1' }, logger: { error: vi.fn() } });
        return putHandler(req, res);
      },
      {
        get: () => route,
        put: (h: Handler) => {
          putHandler = h;
          return route;
        },
      }
    );
    return route;
  },
}));
vi.mock('@bike4mind/database', () => ({ FabFile: { findById: findByIdMock }, adminSettingsRepository: {} }));
vi.mock('@bike4mind/utils', () => ({ getSettingsMap: vi.fn(async () => ({})), getSettingsValue: () => 20 }));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({ getFilesStorage: () => ({ upload: uploadMock }) }));
vi.mock('@bike4mind/server-utils/s3/uploadSizeGate', () => ({ admitLandedUpload: async () => true }));
vi.mock('@bike4mind/server-utils/dataLakes/recomputeStatsForUploadedFile', () => ({
  recomputeStatsForUploadedFile: vi.fn(),
}));

const filesRoute = await import('../files/[id]/upload');
const appFilesRoute = await import('../app-files/[id]/upload');
const importHistoryRoute = await import('../import-history/upload');
const notebookImportRoute = await import('../notebooks/import/upload');

// What uploadFileToUrl sends. Not `fetch`: it adds `Cache-Control: no-cache` to a conditional request,
// which the browser's XHR does not, and that header alone stops Next answering 304.
const serveAndPut = async (
  route: unknown,
  headers: Record<string, string> = { Authorization: 'Bearer test' }
): Promise<{ status: number | undefined; body: string }> => {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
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
  try {
    return await new Promise((resolve, reject) => {
      const req = request({
        host: '127.0.0.1',
        port: (server.address() as AddressInfo).port,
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
  } finally {
    server.close();
  }
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('self-host upload proxies with `If-None-Match: *`', () => {
  // The hosted-stage 404 is the one answer every proxy gives without touching its dependencies.
  it.each([
    ['files/[id]', filesRoute],
    ['app-files/[id]', appFilesRoute],
    ['import-history', importHistoryRoute],
    ['notebooks/import', notebookImportRoute],
  ])('%s answers with its real status, not 304', async (_name, route) => {
    vi.stubEnv('B4M_SELF_HOST', 'false');

    const response = await serveAndPut(route);

    expect(response.status).toBe(404);
  });
});

describe('PUT /api/files/[id]/upload with `If-None-Match: *`', () => {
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

  it('answers a stored upload with 200, not 304', async () => {
    const response = await serveAndPut(filesRoute);

    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ ok: true, fabFileId: 'ff1' });
  });

  it('still writes create-only and answers 409 when the object exists', async () => {
    uploadMock.mockRejectedValue(Object.assign(new Error('exists'), { name: 'PreconditionFailed' }));

    const response = await serveAndPut(filesRoute);

    expect(uploadMock.mock.calls[0][2]).toMatchObject({ IfNoneMatch: '*' });
    expect(response.status).toBe(409);
    expect(JSON.parse(response.body)).toEqual({ error: 'File has already been uploaded' });
  });

  // The client refreshes its session on a 401, so the auth layer's answer has to survive too.
  it('keeps a 401 from the auth layer', async () => {
    const response = await serveAndPut(filesRoute, {});

    expect(response.status).toBe(401);
  });
});
