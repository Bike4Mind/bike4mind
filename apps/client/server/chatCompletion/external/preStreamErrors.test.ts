import { once } from 'node:events';
import { createRequire } from 'node:module';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type NextFunction, type Request, type Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bodyParserErrorHandler, toJsonError } from './preStreamErrors';

const mockLoggerError = vi.hoisted(() => vi.fn());
const mockLoggerWarn = vi.hoisted(() => vi.fn());

vi.mock('@bike4mind/observability', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/observability')>()),
  Logger: class {
    warn = mockLoggerWarn;
    error = mockLoggerError;
    info = vi.fn();
    debug = vi.fn();
  },
}));

const ENDPOINT = '/api/ai/v1/completions';

type Gate = { open: () => void; wait: Promise<void> };

function createGate(): Gate {
  let open = () => {};
  const wait = new Promise<void>(resolve => {
    open = resolve;
  });
  return { open, wait };
}

/** The production shape: an async middleware awaits ahead of express.json, then the error handler. */
function createApp(beforeParse: (req: Request) => Promise<void>) {
  const app = express();
  const handled = createGate();
  app.use(async (req: Request, _res: Response, next: NextFunction) => {
    await beforeParse(req);
    next();
  });
  app.post(ENDPOINT, express.json(), (_req: Request, res: Response) => {
    res.status(200).json({ ok: true });
  });
  const handler = bodyParserErrorHandler({ endpoint: ENDPOINT, logTag: '[CLI_LLM]' });
  app.use(ENDPOINT, (err: unknown, req: Request, res: Response, next: NextFunction) => {
    handler(err, req, res, next);
    handled.open();
  });
  return { app, handled: handled.wait };
}

async function listen(app: express.Express): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(app);
  server.listen(0);
  await once(server, 'listening');
  return { server, port: (server.address() as AddressInfo).port };
}

function postJson(port: number, body: string) {
  return http.request({
    port,
    method: 'POST',
    path: ENDPOINT,
    headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
  });
}

describe('bodyParserErrorHandler', () => {
  let server: http.Server | undefined;

  beforeEach(() => {
    mockLoggerError.mockReset();
    mockLoggerWarn.mockReset();
  });

  afterEach(async () => {
    if (!server) return;
    const closing = server;
    server = undefined;
    closing.closeAllConnections();
    await new Promise(resolve => closing.close(resolve));
  });

  it('logs a warn and writes nothing when the client hangs up while a middleware awaits', async () => {
    const gate = createGate();
    const arrived = createGate();
    const { app, handled } = createApp(async () => {
      arrived.open();
      await gate.wait;
    });
    const listening = await listen(app);
    server = listening.server;

    const request = postJson(listening.port, '{"model":"m"}');
    request.on('error', () => {});
    request.end('{"model":"m"}');
    await arrived.wait;
    request.destroy();
    // Let the server see the socket close before the parser runs.
    await new Promise(resolve => setTimeout(resolve, 50));
    gate.open();
    await handled;

    expect(mockLoggerWarn).toHaveBeenCalledWith(
      '[CLI_LLM] Client disconnected before the request body was parsed',
      expect.objectContaining({ error: expect.objectContaining({ message: 'stream is not readable' }) })
    );
    expect(mockLoggerError).not.toHaveBeenCalled();
  });

  it('keeps an unreadable stream on a still-open connection at error and 500', async () => {
    // Something ahead of the parser consuming the body is a server bug, not a client hang-up.
    const { app } = createApp(async req => {
      req.resume();
      await once(req, 'end');
    });
    const listening = await listen(app);
    server = listening.server;

    const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const request = postJson(listening.port, '{"model":"m"}');
      request.on('error', reject);
      request.on('response', res => {
        let body = '';
        res.on('data', chunk => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      });
      request.end('{"model":"m"}');
    });

    expect(response.status).toBe(500);
    expect(JSON.parse(response.body)).toMatchObject({ error: 'Internal error' });
    expect(mockLoggerError).toHaveBeenCalledWith(
      '[CLI_LLM] Body parser error',
      expect.objectContaining({ error: expect.objectContaining({ message: 'stream is not readable' }) })
    );
    expect(mockLoggerWarn).not.toHaveBeenCalled();
  });

  describe('without a socket', () => {
    function invoke(err: unknown, reqOverrides: Partial<Request> = {}) {
      const req = { headers: {}, socket: { destroyed: false }, ...reqOverrides } as unknown as Request;
      const res = {
        headersSent: false,
        status: vi.fn().mockReturnThis(),
        set: vi.fn().mockReturnThis(),
        json: vi.fn().mockReturnThis(),
      };
      const next = vi.fn();
      bodyParserErrorHandler({ endpoint: ENDPOINT, logTag: '[TURNS]' })(err, req, res as unknown as Response, next);
      return { res, next };
    }

    it('treats an aborted request as the client hanging up', () => {
      const err = Object.assign(new Error('request aborted'), { status: 400, type: 'request.aborted' });
      const { res } = invoke(err, { socket: { destroyed: true } } as unknown as Partial<Request>);
      expect(res.status).not.toHaveBeenCalled();
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        '[TURNS] Client disconnected before the request body was parsed',
        expect.anything()
      );
      expect(mockLoggerError).not.toHaveBeenCalled();
    });

    it('keeps an unexpected parser failure at error and 500', () => {
      const err = Object.assign(new Error('stream encoding should not be set'), {
        status: 500,
        type: 'stream.encoding.set',
      });
      const { res } = invoke(err, { socket: { destroyed: true } } as unknown as Partial<Request>);
      expect(res.status).toHaveBeenCalledWith(500);
      expect(mockLoggerError).toHaveBeenCalledWith('[TURNS] Body parser error', expect.anything());
      expect(mockLoggerWarn).not.toHaveBeenCalled();
    });

    it('answers a malformed body with 400 and no log', () => {
      const err = Object.assign(new SyntaxError('Unexpected token'), { status: 400, type: 'entity.parse.failed' });
      const { res } = invoke(err);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(mockLoggerError).not.toHaveBeenCalled();
      expect(mockLoggerWarn).not.toHaveBeenCalled();
    });
  });
});

describe('toJsonError', () => {
  it('answers a NotFoundError from the other build of @bike4mind/common with 404, not 500', async () => {
    const esm = await import('@bike4mind/common');
    // Both builds in one process, as the ChatCompletion service has when server-utils loads the ESM build.
    const cjs = createRequire(import.meta.url)('@bike4mind/common') as typeof esm;
    expect(cjs.HTTPError).not.toBe(esm.HTTPError);

    for (const build of [cjs, esm]) {
      const { status, body } = toJsonError(new build.NotFoundError('Session not found'), 'req-1');
      expect(status).toBe(404);
      expect(body).toMatchObject({ error: 'Session not found' });
    }
  });
});
