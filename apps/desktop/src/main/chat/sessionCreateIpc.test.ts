import type { ChatSessionSummary } from '@shared/chat';
import { IPC_CHANNELS } from '@shared/ipc';
import { describe, expect, it, vi } from 'vitest';
import { plainSessionMode, registerSessionCreateIpc, type SessionCreation } from './sessionCreateIpc';

type Handler = (event: unknown, request: unknown) => Promise<unknown>;

function register(web: ChatSessionSummary | null = null) {
  const handlers = new Map<string, Handler>();
  const creation: SessionCreation = {
    createSession: vi.fn(async mode => ({ id: 's1', mode }) as ChatSessionSummary),
    createWebSession: vi.fn(async () => web),
    place: vi.fn(async () => ({ failed: false })),
  };
  registerSessionCreateIpc(
    { handle: (channel: string, handler: Handler) => handlers.set(channel, handler) } as never,
    creation
  );
  const create = (request: unknown) => handlers.get(IPC_CHANNELS.chatCreateSession)?.(undefined, request);
  return { creation, create };
}

describe('session create IPC', () => {
  it('starts a Studio session only when the request names it', async () => {
    const { creation, create } = register();
    await create({ mode: 'studio' });
    await create({ sectionId: 'x' });
    await create(undefined);
    expect(vi.mocked(creation.createSession).mock.calls).toEqual([['studio'], ['chat'], ['chat']]);
  });

  describe('a temporary chat', () => {
    it('is created temporary, and never starts a web chat even when the draft asked for one', async () => {
      const web = { model: 'gpt-5', prompt: 'hello', attachments: 0 };
      const { creation, create } = register({ id: 'bw-abc-n1' } as ChatSessionSummary);
      await create({ temporary: true, web });
      expect(vi.mocked(creation.createSession).mock.calls).toEqual([['chat', { temporary: true }]]);
      expect(creation.createWebSession).not.toHaveBeenCalled();
    });

    it('is only honoured for a Chat session, and only for an explicit true', async () => {
      const { creation, create } = register();
      await create({ mode: 'studio', temporary: true });
      await create({ temporary: 'yes' });
      expect(vi.mocked(creation.createSession).mock.calls).toEqual([['studio'], ['chat']]);
    });
  });

  it('reads anything else the renderer sends as Chat', () => {
    for (const value of ['code', 'STUDIO', 1, null, {}]) expect(plainSessionMode(value)).toBe('chat');
    expect(plainSessionMode('studio')).toBe('studio');
  });

  describe('a first send asking for a web chat', () => {
    const web = { model: 'gpt-5', prompt: 'hello', attachments: 0 };

    it('starts the web chat when main can, and places it like any other', async () => {
      const linked = { id: 'bw-abc-n1', mode: 'chat' } as ChatSessionSummary;
      const { creation, create } = register(linked);
      await expect(create({ sectionId: 'x', web })).resolves.toMatchObject({ session: linked });
      expect(creation.createWebSession).toHaveBeenCalledWith(web);
      expect(creation.createSession).not.toHaveBeenCalled();
      expect(creation.place).toHaveBeenCalledWith('bw-abc-n1', 'x');
    });

    it('falls back to a local chat when main cannot start one', async () => {
      const { creation, create } = register(null);
      await expect(create({ web })).resolves.toMatchObject({ session: { id: 's1' } });
      expect(vi.mocked(creation.createSession).mock.calls).toEqual([['chat']]);
    });

    it('never asks for a Studio session or a malformed request', async () => {
      const { creation, create } = register({ id: 'bw-abc-n1' } as ChatSessionSummary);
      await create({ mode: 'studio', web });
      await create({ web: { model: '', prompt: 'x', attachments: 0 } });
      await create({ web: { model: 'gpt-5', prompt: 'x', attachments: -1 } });
      await create({ web: 'yes' });
      expect(creation.createWebSession).not.toHaveBeenCalled();
      expect(vi.mocked(creation.createSession).mock.calls).toEqual([['studio'], ['chat'], ['chat'], ['chat']]);
    });
  });
});
