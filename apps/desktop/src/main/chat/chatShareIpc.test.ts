import { AxiosError, AxiosHeaders } from 'axios';
import { describe, expect, it, vi } from 'vitest';
import type { ChatSession } from '@shared/chat';
import { IPC_CHANNELS } from '@shared/ipc';
import { registerChatShareIpc, type ChatShareHttp } from './chatShareIpc';

type Handler = (event: unknown, arg: unknown) => unknown;

const NOTEBOOK = 'abc123';

function session(origin: ChatSession['importOrigin']): ChatSession {
  return { id: 's1', importOrigin: origin } as ChatSession;
}

const webChat = session({ kind: 'b4m-web', sourceId: NOTEBOOK, importedAt: 'x', sourceUpdatedAt: 'x' });
const copyChat = session({
  kind: 'b4m-web',
  sourceId: NOTEBOOK,
  importedAt: 'x',
  sourceUpdatedAt: 'x',
  forkedAt: 'y',
});
const localChat = session(undefined);

function httpError(status: number | undefined, data?: unknown): AxiosError {
  const config = { headers: new AxiosHeaders() };
  return new AxiosError(
    'failed',
    status ? 'ERR_BAD_RESPONSE' : 'ERR_NETWORK',
    config,
    undefined,
    status ? { status, statusText: '', data, headers: {}, config } : undefined
  );
}

function register({
  stored = webChat,
  http = {
    get: vi.fn(),
    post: vi.fn(),
    delete: vi.fn(),
  },
  signedIn = true,
}: {
  stored?: ChatSession | null;
  http?: Record<keyof ChatShareHttp, ReturnType<typeof vi.fn>>;
  signedIn?: boolean;
} = {}) {
  const handlers = new Map<string, Handler>();
  const openNotebookOnWeb = vi.fn(async () => undefined);
  registerChatShareIpc({ handle: (channel: string, handler: Handler) => handlers.set(channel, handler) } as never, {
    getHttp: () => (signedIn ? (http as unknown as ChatShareHttp) : null),
    getUserId: () => 'me',
    getSession: async () => stored,
    openNotebookOnWeb,
    logger: { warn: vi.fn() },
  });
  const call = (channel: string, arg: unknown) => handlers.get(channel)?.(undefined, arg);
  return { http, call, openNotebookOnWeb };
}

describe('chat share IPC', () => {
  it('creates a read-and-share link for the web chat behind the session', async () => {
    const { http, call } = register();
    http.post.mockResolvedValue({ data: { link: 'https://web/invite/1' } });
    await expect(call(IPC_CHANNELS.chatShareCreateLink, 's1')).resolves.toEqual({
      ok: true,
      link: 'https://web/invite/1',
    });
    expect(http.post).toHaveBeenCalledWith(`/api/v1/sessions/${NOTEBOOK}/invites`, { permissions: ['read', 'share'] });
  });

  it("shares a copy's web original", async () => {
    const { http, call } = register({ stored: copyChat });
    http.post.mockResolvedValue({ data: { link: 'l' } });
    await call(IPC_CHANNELS.chatShareCreateLink, 's1');
    expect(http.post).toHaveBeenCalledWith(`/api/v1/sessions/${NOTEBOOK}/invites`, expect.anything());
  });

  it('never calls the server for a chat on this computer, a bad id or a signed-out app', async () => {
    for (const setup of [{ stored: localChat }, { stored: null }, { signedIn: false }]) {
      const { http, call } = register(setup);
      const result = (await call(IPC_CHANNELS.chatShareCreateLink, 's1')) as { ok: boolean };
      expect(result.ok).toBe(false);
      expect(http.post).not.toHaveBeenCalled();
    }
    const { http, call } = register();
    for (const bad of [undefined, 7, '', {}]) await call(IPC_CHANNELS.chatShareCreateLink, bad);
    expect(http.post).not.toHaveBeenCalled();
  });

  it("reports the server's resolved recipient count for an invite", async () => {
    const { http, call } = register();
    http.post.mockResolvedValue({ data: { link: 'l', recipients: { pending: ['u1'] } } });
    await expect(
      call(IPC_CHANNELS.chatShareInvite, { sessionId: 's1', recipients: ['a@example.com', 'alice'] })
    ).resolves.toEqual({ ok: true, invited: 1 });
    expect(http.post).toHaveBeenCalledWith(`/api/v1/sessions/${NOTEBOOK}/invites`, {
      permissions: ['read', 'share'],
      recipients: ['a@example.com', 'alice'],
    });
  });

  it("passes the server's message through, and marks an unreachable server as a network failure", async () => {
    const { http, call } = register();
    http.post.mockRejectedValueOnce(httpError(422, { error: '"nobody@" is not an email address.' }));
    await expect(call(IPC_CHANNELS.chatShareInvite, { sessionId: 's1', recipients: ['nobody@'] })).resolves.toEqual({
      ok: false,
      error: '"nobody@" is not an email address.',
      network: false,
    });
    http.post.mockRejectedValueOnce(httpError(undefined));
    await expect(call(IPC_CHANNELS.chatShareCreateLink, 's1')).resolves.toMatchObject({ ok: false, network: true });
  });

  it('rejects an invite naming nobody without a request', async () => {
    const { http, call } = register();
    const result = (await call(IPC_CHANNELS.chatShareInvite, { sessionId: 's1', recipients: [] })) as { ok: boolean };
    expect(result.ok).toBe(false);
    expect(http.post).not.toHaveBeenCalled();
  });

  it('turns off links on the web route and reads a 404 as no links', async () => {
    const { http, call } = register();
    http.delete.mockResolvedValueOnce({ data: [] });
    await expect(call(IPC_CHANNELS.chatShareTurnOffLinks, 's1')).resolves.toEqual({ ok: true, outcome: 'off' });
    expect(http.delete).toHaveBeenCalledWith(`/api/Session/${NOTEBOOK}/invites`, { data: {} });
    http.delete.mockRejectedValueOnce(httpError(404, { error: 'Not found' }));
    await expect(call(IPC_CHANNELS.chatShareTurnOffLinks, 's1')).resolves.toEqual({ ok: true, outcome: 'none' });
  });

  it('reads ownership and the policy hint, and treats a failed read as no hint', async () => {
    const policy = { allowPublicLinks: false, allowExternalSharing: true, allowedDomains: [] };
    const { http, call } = register();
    http.get.mockImplementation(async (url: string) =>
      url.endsWith('/sharingPolicy') ? { data: { policy } } : { data: { userId: 'me' } }
    );
    await expect(call(IPC_CHANNELS.chatShareGetInfo, 's1')).resolves.toEqual({ ok: true, isOwner: true, policy });

    http.get.mockImplementation(async (url: string) => {
      if (url.endsWith('/sharingPolicy')) throw httpError(500);
      return { data: { userId: 'someone-else' } };
    });
    await expect(call(IPC_CHANNELS.chatShareGetInfo, 's1')).resolves.toEqual({
      ok: true,
      isOwner: false,
      policy: null,
    });
  });

  it('opens the notebook on web only for a chat that has one', async () => {
    const { call, openNotebookOnWeb } = register();
    await call(IPC_CHANNELS.chatShareOpenOnWeb, 's1');
    expect(openNotebookOnWeb).toHaveBeenCalledWith(NOTEBOOK);
    const local = register({ stored: localChat });
    await local.call(IPC_CHANNELS.chatShareOpenOnWeb, 's1');
    expect(local.openNotebookOnWeb).not.toHaveBeenCalled();
  });
});
