import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { DESKTOP_SHELL_RESULT_PATH, type SessionTurnDesktopToolEvent } from '@bike4mind/common';
import express from 'express';
import { afterEach, expect, it, vi } from 'vitest';
import {
  desktopDirectoryTool,
  desktopShellTool,
  receiveDesktopShellResult,
  registerDesktopShellResultRoute,
} from './desktopShellTool';

const db = vi.hoisted(() => ({ create: vi.fn(), findOne: vi.fn(), deleteOne: vi.fn(), updateOne: vi.fn() }));
vi.mock('@bike4mind/database', () => ({ Cache: db, mongoose: { connection: { readyState: 1 } } }));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: {} }));
const resolveAuth = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/cli/resolveContractAuth', () => ({ resolveContractAuth: resolveAuth }));

afterEach(() => {
  vi.resetAllMocks();
});

it.each([
  {
    type: 'desktop_shell',
    factory: desktopShellTool,
    input: { command: 'git --version', description: 'Show the Git version' },
    answer: 'git version 2',
  },
  {
    type: 'desktop_directory',
    factory: desktopDirectoryTool,
    input: { path: '~/Downloads', reason: 'Find the largest file there' },
    answer: 'The folder is shared',
  },
])('returns the signed-in desktop result to the waiting $type call', async ({ type, factory, input, answer }) => {
  let output: string | undefined;
  db.findOne.mockReturnValue({ select: () => ({ lean: async () => ({ result: { output } }) }) });
  db.deleteOne.mockResolvedValue(undefined);
  db.updateOne.mockImplementation(async (_filter, update) => {
    output = update.$set['result.output'];
    return { modifiedCount: 1 };
  });
  const disconnected = new AbortController();
  const send = vi.fn<(event: SessionTurnDesktopToolEvent) => void>();
  const tool = factory('quest', 'user', disconnected.signal, send)(() => undefined);
  const pending = tool.toolFn(input);
  await vi.waitUntil(() => send.mock.calls.length > 0, { interval: 5 });
  const [request] = send.mock.calls[0];
  expect(request).toMatchObject({ type, quest_id: 'quest', input });
  await expect(receiveDesktopShellResult(request.call_id, 'user', answer)).resolves.toBe(true);
  expect(db.updateOne).toHaveBeenCalledWith(
    expect.objectContaining({ 'result.userId': 'user', 'result.output': { $exists: false } }),
    { $set: { 'result.output': answer } },
    { runValidators: true }
  );
  await expect(pending).resolves.toBe(answer);
  expect(db.deleteOne).toHaveBeenCalledOnce();
});

it('cleans up a pending request when Desktop disconnects', async () => {
  db.findOne.mockReturnValue({ select: () => ({ lean: async () => ({ result: {} }) }) });
  db.deleteOne.mockResolvedValue(undefined);
  const disconnected = new AbortController();
  const tool = desktopShellTool('quest', 'user', disconnected.signal, () => disconnected.abort())(() => undefined);
  await expect(tool.toolFn({ command: 'pwd', description: 'Show the working directory' })).resolves.toContain(
    'Desktop did not return a result'
  );
  expect(db.deleteOne).toHaveBeenCalledOnce();
});

it('receives results over HTTP for the signed-in user and rejects retries and API keys', async () => {
  const app = express();
  registerDesktopShellResultRoute(app);
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const callId = randomUUID();
    const reply = () =>
      fetch(`http://127.0.0.1:${port}${DESKTOP_SHELL_RESULT_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer token' },
        body: JSON.stringify({ call_id: callId, output: 'git version 2' }),
      });

    resolveAuth.mockResolvedValue({ method: 'jwt', userId: 'user' });
    db.updateOne.mockResolvedValueOnce({ modifiedCount: 1 }).mockResolvedValueOnce({ modifiedCount: 0 });
    expect((await reply()).status).toBe(204);
    expect((await reply()).status).toBe(404);
    expect(db.updateOne).toHaveBeenCalledWith(
      expect.objectContaining({ 'result.userId': 'user', 'result.output': { $exists: false } }),
      { $set: { 'result.output': 'git version 2' } },
      { runValidators: true }
    );
    resolveAuth.mockResolvedValue({ method: 'apiKey', userId: 'user' });
    expect((await reply()).status).toBe(401);
    expect(db.updateOne).toHaveBeenCalledTimes(2);
  } finally {
    server.close();
  }
});
