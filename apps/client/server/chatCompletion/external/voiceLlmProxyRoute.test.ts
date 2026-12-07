import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockTurn = vi.hoisted(() => vi.fn());
const mockConnectDB = vi.hoisted(() => vi.fn());
const mockMongoose = vi.hoisted(() => ({ connection: { readyState: 1 } }));

vi.mock('@server/voice/llmProxyTurn', () => ({ handleVoiceLlmProxyTurn: mockTurn }));
vi.mock('@bike4mind/database', () => ({ connectDB: mockConnectDB, mongoose: mockMongoose }));
vi.mock('@bike4mind/server-utils/utils/config', () => ({
  Config: { MONGODB_URI: 'mongodb://db/%STAGE%', STAGE: 'test' },
}));
vi.mock('@bike4mind/observability', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/observability')>()),
  Logger: class {
    warn = vi.fn();
    error = vi.fn();
    info = vi.fn();
    debug = vi.fn();
  },
}));

import { registerVoiceLlmProxyRoutes, VOICE_LLM_PROXY_ENDPOINT } from './voiceLlmProxyRoute';

let server: http.Server;
let port: number;
let tracked: Promise<void>[];

beforeEach(async () => {
  mockTurn.mockReset();
  mockConnectDB.mockReset();
  mockMongoose.connection.readyState = 1;
  tracked = [];
  const app = express();
  registerVoiceLlmProxyRoutes(app, p => tracked.push(p));
  server = http.createServer(app);
  server.listen(0);
  await once(server, 'listening');
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  server.close();
  await once(server, 'close');
});

const post = (body: string) =>
  fetch(`http://127.0.0.1:${port}${VOICE_LLM_PROXY_ENDPOINT}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });

describe('voice LLM proxy route', () => {
  it('serves the path ElevenLabs calls', () => {
    expect(VOICE_LLM_PROXY_ENDPOINT).toBe('/api/voice/v2/llm-proxy/chat/completions');
  });

  it('hands the parsed body to the turn and streams what it writes as it is written', async () => {
    let releaseSecond = () => {};
    mockTurn.mockImplementation(async ({ res }) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.flushHeaders();
      res.write('data: one\n\n');
      await new Promise<void>(resolve => {
        releaseSecond = resolve;
      });
      res.write('data: two\n\n');
      res.end();
    });

    const response = await post(JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }));
    const reader = response.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toBe('data: one\n\n');
    releaseSecond();
    const second = new TextDecoder().decode((await reader.read()).value);
    expect(second).toBe('data: two\n\n');

    expect(mockTurn.mock.calls[0][0].body).toEqual({ messages: [{ role: 'user', content: 'hi' }] });
    expect(mockTurn.mock.calls[0][0].requestId).toEqual(expect.any(String));
    await Promise.all(tracked);
    expect(tracked).toHaveLength(1);
  });

  it('keeps a drain waiting for the cleanup a turn runs after its reply has ended', async () => {
    let finishCleanup = () => {};
    mockTurn.mockImplementation(async ({ res }) => {
      res.status(200).json({});
      await new Promise<void>(resolve => {
        finishCleanup = resolve;
      });
    });

    const response = await post('{}');
    expect(response.status).toBe(200);
    const drained = vi.fn();
    void Promise.all(tracked).then(drained);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(drained).not.toHaveBeenCalled();

    finishCleanup();
    await Promise.all(tracked);
    expect(drained).toHaveBeenCalled();
  });

  it('connects the database first when the connection is down', async () => {
    mockMongoose.connection.readyState = 0;
    mockTurn.mockImplementation(async ({ res }) => res.status(200).json({}));
    await post('{}');
    expect(mockConnectDB).toHaveBeenCalledWith('mongodb://db/test', expect.anything());
  });

  it('answers 503 when the turn throws before sending anything', async () => {
    mockTurn.mockRejectedValue(new Error('boom'));
    const response = await post('{}');
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: 'Service temporarily unavailable' });
  });

  it('rejects a malformed body without running a turn', async () => {
    const response = await post('{not json');
    expect(response.status).toBe(400);
    expect(mockTurn).not.toHaveBeenCalled();
  });
});
