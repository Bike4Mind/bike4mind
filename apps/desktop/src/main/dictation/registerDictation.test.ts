import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMain } from 'electron';
import { IPC_CHANNELS } from '@shared/ipc';

const harness = vi.hoisted(() => ({ transcribe: vi.fn() }));
vi.mock('./transcribeAudio', () => ({ transcribeAudio: harness.transcribe }));
vi.mock('./micAccess', () => ({ requestMicAccess: vi.fn(), openMicSettings: vi.fn() }));

import { registerDictation } from './registerDictation';

type Handler = (event: unknown, raw?: unknown) => Promise<unknown>;

function register(client: unknown) {
  const handlers = new Map<string, Handler>();
  const ipc = { handle: (channel: string, handler: Handler) => handlers.set(channel, handler) } as unknown as IpcMain;
  const auth = { getSessionBoundApiClient: () => client } as never;
  registerDictation({ ipc, auth });
  return (raw: unknown) => handlers.get(IPC_CHANNELS.dictationTranscribe)?.({}, raw);
}

beforeEach(() => harness.transcribe.mockReset());

describe('registerDictation', () => {
  it('transcribes a valid recording with the session-bound client', async () => {
    const client = {};
    const audio = new Uint8Array([1, 2]);
    harness.transcribe.mockResolvedValue({ ok: true, text: 'hi' });
    expect(await register(client)({ audio })).toEqual({ ok: true, text: 'hi' });
    expect(harness.transcribe).toHaveBeenCalledWith(client, audio);
  });

  it('fails without calling the server when signed out', async () => {
    expect(await register(null)({ audio: new Uint8Array([1]) })).toEqual({ ok: false, reason: 'failed' });
    expect(harness.transcribe).not.toHaveBeenCalled();
  });

  it.each([
    ['nothing', undefined],
    ['an empty recording', { audio: new Uint8Array() }],
    ['an oversized recording', { audio: new Uint8Array(25 * 1024 * 1024 + 1) }],
    ['audio that is not bytes', { audio: 'abc' }],
    ['an extra field', { audio: new Uint8Array([1]), organization_id: 'o' }],
  ])('refuses %s', async (_name, raw) => {
    expect(await register({})(raw)).toEqual({ ok: false, reason: 'failed' });
    expect(harness.transcribe).not.toHaveBeenCalled();
  });
});
