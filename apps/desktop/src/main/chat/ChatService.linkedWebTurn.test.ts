import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import type { ChatSession, ChatStreamEvent } from '@shared/chat';
import { LINKED_RUNNING_LEASE_MS } from '@shared/webLinkedChat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PERSONAL_PAYER, setBillingPayerSource } from '../account/billingPayer';
import { ChatService } from './ChatService';
import { AttachmentStore } from './AttachmentStore';
import { MessageQueue } from './MessageQueue';
import { SessionStore } from './SessionStore';
import type { ModelCatalog } from './ModelCatalog';
import type { AccessStore } from './tools/AccessStore';
import { ApprovalGate } from './tools/ApprovalGate';

vi.mock('../git/hostGitArgs', async importOriginal =>
  (await import('./plainFolderGit.testHelper')).skipGitOutsideRepositories(await importOriginal())
);

const frame = (payload: unknown) => `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`;

const SESSION_ID = 'bw-scope-nb1';

function webChat(overrides: Partial<ChatSession['importOrigin'] & object> = {}): ChatSession {
  return {
    id: SESSION_ID,
    title: 'Notebook',
    model: 'claude-sonnet',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    mode: 'chat',
    approvalMode: 'ask',
    reasoningEffort: 'default',
    importOrigin: {
      kind: 'b4m-web',
      sourceId: 'nb1',
      importedAt: '2026-01-01T00:00:00.000Z',
      sourceUpdatedAt: '2026-01-01T00:00:00.000Z',
      ...overrides,
    },
    messages: [
      { id: 'bw-q0-p', role: 'user', content: 'earlier', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'bw-q0-r', role: 'assistant', content: 'answer', createdAt: '2026-01-01T00:00:00.000Z' },
    ],
  };
}

describe('ChatService linked web turns', () => {
  let store: SessionStore;
  let service: ChatService;
  let events: ChatStreamEvent[];
  let streams: PassThrough[];
  let post: ReturnType<typeof vi.fn>;
  let queue: MessageQueue;
  let stopReplyAnswer: () => Promise<unknown>;
  let deps: ConstructorParameters<typeof ChatService>[0];
  const turnPosts = () => post.mock.calls.filter(call => !String(call[0]).includes('stop-reply'));
  const stopPosts = () => post.mock.calls.filter(call => String(call[0]).includes('stop-reply'));

  const streamFor = (index: number) => {
    streams[index] ??= new PassThrough();
    return streams[index];
  };
  const waitForEvent = (type: ChatStreamEvent['type']) =>
    vi.waitUntil(() => events.some(event => event.type === type), { timeout: 2000, interval: 5 });
  const waitForPost = (count = 1) => vi.waitUntil(() => turnPosts().length >= count, { timeout: 2000, interval: 5 });

  beforeEach(async () => {
    store = new SessionStore(await mkdtemp(join(tmpdir(), 'b4m-linked-')), 'test-model');
    events = [];
    const emitted = events;
    streams = [];
    stopReplyAnswer = async () => ({ data: { status: 'cancelled', questId: 'q1' }, status: 200 });
    let streamCount = 0;
    const boundPost = vi
      .fn()
      .mockImplementation((url: string) =>
        url.endsWith('/desktop-shell-result')
          ? Promise.resolve({ status: 204 })
          : url.includes('stop-reply')
            ? stopReplyAnswer()
            : Promise.resolve({ data: streamFor(streamCount++), status: 200 })
      );
    post = boundPost;
    const apiClient = {
      get: vi.fn().mockResolvedValue({ sseCompletionsUrl: '' }),
      getAxiosInstance: () => ({ post: boundPost }),
    } as unknown as AuthenticatedApiClient;
    deps = {
      store,
      attachments: new AttachmentStore(await mkdtemp(join(tmpdir(), 'b4m-linked-att-')), {
        debug: vi.fn(),
        warn: vi.fn(),
      }),
      access: { list: async () => [] } as unknown as AccessStore,
      logger: { debug: vi.fn(), warn: vi.fn() },
      queue: (queue = new MessageQueue(() => undefined)),
      getApiClient: () => apiClient,
      getEnvironmentUrl: () => 'http://localhost:3000',
      emit: event => emitted.push(event),
    };
    service = new ChatService(deps);
    await store.putImported(webChat());
  });

  /** Sends and serves the turn's `turn` frame, which is what the send resolves on. */
  const sendLinked = async (text = 'new question') => {
    const sent = service.send(SESSION_ID, text);
    await waitForPost();
    streamFor(0).write(frame({ type: 'meta', requestId: 'r1' }));
    streamFor(0).write(frame({ type: 'turn', quest_id: 'q1', session_id: 'nb1' }));
    return sent;
  };

  it('leaves no turn marker: the web session owns the turn, so the startup sweep must not settle it', async () => {
    const writeTurnMarker = vi.spyOn(store, 'writeTurnMarker');

    await sendLinked();
    streamFor(0).write(frame({ type: 'delta', quest_id: 'q1', slot: 0, text: 'Hello' }));
    streamFor(0).write(frame({ type: 'settled', quest_id: 'q1', status: 'done', failed: false }));
    streamFor(0).write(frame('[DONE]'));
    await waitForEvent('done');

    expect(writeTurnMarker).not.toHaveBeenCalled();
  });

  it('sends the turn to the web session and stores it under the importer ids, unforked', async () => {
    const result = await sendLinked();
    expect(result).toEqual({ ok: true, messageId: 'bw-q1-r' });
    expect(post).toHaveBeenCalledWith(
      '/api/v1/turns',
      expect.objectContaining({ session_id: 'nb1', message: 'new question', model: 'claude-sonnet' }),
      expect.objectContaining({ responseType: 'stream' })
    );

    expect(await service.setSessionModel(SESSION_ID, 'gpt-5')).toMatchObject({ model: 'gpt-5' });

    streamFor(0).write(frame({ type: 'delta', quest_id: 'q1', slot: 0, text: 'Hel' }));
    streamFor(0).write(frame({ type: 'delta', quest_id: 'q1', slot: 0, text: 'lo' }));
    streamFor(0).write(frame({ type: 'settled', quest_id: 'q1', status: 'done', failed: false }));
    streamFor(0).write(frame('[DONE]'));
    await waitForEvent('done');

    expect(events.filter(event => event.type === 'delta').map(event => (event as { text: string }).text)).toEqual([
      'Hel',
      'lo',
    ]);
    expect(events.find(event => event.type === 'done')).toMatchObject({
      messageId: 'bw-q1-r',
      content: 'Hello',
      model: 'claude-sonnet',
    });
    const stored = await store.get(SESSION_ID);
    expect(stored?.model).toBe('gpt-5');
    expect(stored?.messages.map(message => [message.id, message.content])).toEqual([
      ['bw-q0-p', 'earlier'],
      ['bw-q0-r', 'answer'],
      ['bw-q1-p', 'new question'],
      ['bw-q1-r', 'Hello'],
    ]);
    expect(stored?.messages.at(-1)?.model).toBe('claude-sonnet');
    expect(stored?.importOrigin?.forkedAt).toBeUndefined();
  });

  describe('who pays for the turn', () => {
    afterEach(() => setBillingPayerSource(() => PERSONAL_PAYER));

    it('sends an explicit null for Personal, since an omitted organization bills the home org', async () => {
      setBillingPayerSource(() => PERSONAL_PAYER);
      await sendLinked();
      expect(turnPosts()[0][1]).toHaveProperty('organization_id', null);
    });

    it('sends the selected organization when one pays', async () => {
      setBillingPayerSource(() => ({ organization_id: 'org-1' }));
      await sendLinked();
      expect(turnPosts()[0][1]).toHaveProperty('organization_id', 'org-1');
    });
  });

  describe('the Bike4Mind project the chat is in', () => {
    it("sends the notebook's project with the turn", async () => {
      const asked: string[] = [];
      deps.webProjectIdFor = notebookId => {
        asked.push(notebookId);
        return 'project-1';
      };
      service = new ChatService(deps);
      await sendLinked();
      expect(asked).toHaveLength(1);
      expect(turnPosts()[0][1]).toHaveProperty('project_id', 'project-1');
    });

    it('sends no project for a chat in none', async () => {
      deps.webProjectIdFor = () => undefined;
      service = new ChatService(deps);
      await sendLinked();
      expect(turnPosts()[0][1]).not.toHaveProperty('project_id');
    });

    const refuseProject = (status: number, body: Record<string, unknown>) =>
      post.mockRejectedValueOnce(
        Object.assign(new Error(`Request failed with status code ${status}`), {
          isAxiosError: true,
          response: { status, data: JSON.stringify(body) },
        })
      );

    it('says the project is gone and re-reads the project list on a 404', async () => {
      const onWebProjectMissing = vi.fn();
      deps.webProjectIdFor = () => 'project-1';
      deps.onWebProjectMissing = onWebProjectMissing;
      service = new ChatService(deps);
      refuseProject(404, { message: 'Project not found' });

      expect(await service.send(SESSION_ID, 'new question')).toEqual({
        ok: false,
        error:
          "This chat's project is no longer available to you, so the message was not sent. Send it again to continue without the project.",
      });
      expect(onWebProjectMissing).toHaveBeenCalledOnce();
    });

    it('says the sign-in cannot use projects on a 403 with no error code', async () => {
      deps.webProjectIdFor = () => 'project-1';
      service = new ChatService(deps);
      refuseProject(403, { message: 'Missing projects:read' });

      expect(await service.send(SESSION_ID, 'new question')).toMatchObject({
        ok: false,
        error: expect.stringMatching(/^This sign-in cannot use Bike4Mind projects.*Missing projects:read/),
      });
    });

    it("keeps the server's words for a 403 that carries an error code, or a 404 with no project", async () => {
      deps.webProjectIdFor = () => 'project-1';
      service = new ChatService(deps);
      refuseProject(403, { message: 'Account suspended', errorCode: 'account_suspended' });
      expect(await service.send(SESSION_ID, 'new question')).toMatchObject({
        error: expect.stringMatching(/^Account suspended/),
      });

      const onWebProjectMissing = vi.fn();
      deps.webProjectIdFor = () => undefined;
      deps.onWebProjectMissing = onWebProjectMissing;
      service = new ChatService(deps);
      refuseProject(404, { message: 'Session not found' });
      expect(await service.send(SESSION_ID, 'new question')).toMatchObject({
        error: expect.stringMatching(/^Session not found/),
      });
      expect(onWebProjectMissing).not.toHaveBeenCalled();
    });
  });

  it.each(['once', 'deny', 'auto'] as const)(
    'returns a local command result after %s without forking the chat',
    async decision => {
      const approvals = new ApprovalGate();
      deps.approvals = approvals;
      service = new ChatService(deps);
      const folder = await realpath(await mkdtemp(join(tmpdir(), 'b4m-linked-shell-')));
      expect(await service.shareDirectory(SESSION_ID, folder)).toMatchObject({ status: 'added' });
      await store.setApprovalMode(SESSION_ID, decision === 'auto' ? 'auto' : 'full');
      expect(await sendLinked('Print the working directory')).toMatchObject({ ok: true });
      expect(post.mock.calls[0][1]).toMatchObject({ desktop_shell: true });

      const callId = randomUUID();
      const request = frame({
        type: 'desktop_shell',
        quest_id: 'q1',
        call_id: callId,
        input: { command: 'pwd -P', description: 'Print the working directory' },
        expires_at: Date.now() + 20_000,
      });
      streamFor(0).write(request);
      streamFor(0).write(request);
      if (decision !== 'auto') {
        await waitForEvent('tool-start');
        const card = events.find(event => event.type === 'tool-start')?.call;
        expect(card).toMatchObject({ status: 'awaiting-approval', approvalOnceOnly: true });
        expect(post).toHaveBeenCalledTimes(1);
        approvals.resolve(card!.approvalId!, { decision });
      }

      await waitForPost(2);
      expect(post.mock.calls[1][0]).toBe('/api/v1/turns/desktop-shell-result');
      expect(post.mock.calls[1][1]).toMatchObject({ call_id: callId });
      expect(post.mock.calls[1][1].output).toContain(decision === 'deny' ? 'declined' : folder);
      streamFor(0).write(frame({ type: 'settled', quest_id: 'q1', status: 'done', failed: false }));
      streamFor(0).write(frame('[DONE]'));
      await waitForEvent('done');
      if (decision === 'auto') {
        const toolStarts = events.filter(event => event.type === 'tool-start').map(event => event.call.status);
        expect(toolStarts).toEqual(['running']);
      }
      expect(post).toHaveBeenCalledTimes(2);
      expect((await store.get(SESSION_ID))?.importOrigin?.forkedAt).toBeUndefined();
    }
  );

  it.each(['once', 'deny', 'stop'] as const)('handles a synced folder request with %s', async decision => {
    const approvals = new ApprovalGate();
    deps.approvals = approvals;
    service = new ChatService(deps);
    await store.setApprovalMode(SESSION_ID, 'auto');
    const folder = await realpath(await mkdtemp(join(tmpdir(), 'b4m-linked-directory-')));
    await sendLinked('What files are in this folder?');
    expect(post.mock.calls[0][1]).toMatchObject({ desktop_shell: true, desktop_directory: true });

    const callId = randomUUID();
    const input = { path: folder, reason: 'List the files you asked about' };
    const request = {
      type: 'desktop_directory',
      quest_id: 'q1',
      call_id: callId,
      input,
      expires_at: Date.now() + 20_000,
    };
    streamFor(0).write(frame(request));
    streamFor(0).write(frame(request));
    await waitForEvent('tool-start');
    const card = events.find(event => event.type === 'tool-start')?.call;
    expect(card).toMatchObject({ name: 'request_directory', input, status: 'awaiting-approval' });
    expect((await store.get(SESSION_ID))?.grantedDirectories ?? []).toEqual([]);
    expect(turnPosts()).toHaveLength(1);

    if (decision === 'stop') {
      service.stop(SESSION_ID);
      await waitForEvent('done');
      expect(turnPosts()).toHaveLength(1);
      expect((await store.get(SESSION_ID))?.grantedDirectories ?? []).toEqual([]);
      return;
    }

    approvals.resolve(card!.approvalId!, { decision });
    await waitForPost(2);
    expect(post.mock.calls[1][0]).toBe('/api/v1/turns/desktop-shell-result');
    expect(post.mock.calls[1][1]).toMatchObject({
      call_id: callId,
      output: expect.stringContaining(decision === 'once' ? folder : 'declined'),
    });
    expect((await store.get(SESSION_ID))?.grantedDirectories ?? []).toEqual(decision === 'once' ? [folder] : []);

    const nextId = randomUUID();
    streamFor(0).write(
      frame(
        decision === 'once'
          ? {
              ...request,
              type: 'desktop_shell',
              call_id: nextId,
              input: { command: 'pwd -P', description: 'Show the shared folder', cwd: folder },
            }
          : { ...request, call_id: nextId }
      )
    );
    await waitForPost(3);
    expect(post.mock.calls[2][1]).toMatchObject({
      call_id: nextId,
      output: expect.stringContaining(decision === 'once' ? folder : 'already declined'),
    });
    expect(
      events.filter(event => event.type === 'tool-start' && event.call.status === 'awaiting-approval')
    ).toHaveLength(1);
    streamFor(0).write(frame({ type: 'settled', quest_id: 'q1', status: 'done', failed: false }));
    streamFor(0).write(frame('[DONE]'));
    await waitForEvent('done');
    const stored = await store.get(SESSION_ID);
    expect(stored?.importOrigin?.forkedAt).toBeUndefined();
    expect(stored?.messages.at(-1)?.toolCalls?.[0]).toMatchObject({
      name: 'request_directory',
      input: { outcome: { status: decision === 'once' ? 'granted' : 'declined' } },
    });
  });

  it('shares nothing when the synced chat changes while its folder card is open', async () => {
    const approvals = new ApprovalGate();
    deps.approvals = approvals;
    service = new ChatService(deps);
    const folder = await realpath(await mkdtemp(join(tmpdir(), 'b4m-linked-directory-')));
    await sendLinked('What files are in this folder?');

    const callId = randomUUID();
    streamFor(0).write(
      frame({
        type: 'desktop_directory',
        quest_id: 'q1',
        call_id: callId,
        input: { path: folder, reason: 'List the files you asked about' },
        expires_at: Date.now() + 20_000,
      })
    );
    await waitForEvent('tool-start');
    const card = events.find(event => event.type === 'tool-start')?.call;

    const session = (await store.get(SESSION_ID))!;
    await store.putImported({ ...session, importOrigin: { ...session.importOrigin!, sourceId: 'nb2' } });
    approvals.resolve(card!.approvalId!, { decision: 'once' });

    await waitForPost(2);
    expect(post.mock.calls[1][1]).toMatchObject({
      call_id: callId,
      output: expect.stringContaining('changed or disappeared'),
    });
    expect((await store.get(SESSION_ID))?.grantedDirectories ?? []).toEqual([]);
  });

  describe('when the server refuses the model', () => {
    const refuse = (status: number) =>
      post.mockRejectedValueOnce(
        Object.assign(new Error(`Request failed with status code ${status}`), {
          isAxiosError: true,
          response: { status, data: JSON.stringify({ message: 'Invalid model: "claude-sonnet" is not available' }) },
        })
      );
    const withWebList = (catalog: { models: { id: string; name: string }[]; error?: string }) => {
      const listWebChat = vi.fn().mockResolvedValue(catalog);
      deps.models = { listWebChat } as unknown as ModelCatalog;
      return listWebChat;
    };

    it.each([400, 403, 422])('names the model and asks for another when a fresh list lacks it (%i)', async status => {
      const listWebChat = withWebList({ models: [{ id: 'gpt-5', name: 'GPT-5' }] });
      refuse(status);
      const result = await service.send(SESSION_ID, 'new question');

      expect(listWebChat).toHaveBeenCalledWith(true);
      expect(result).toEqual({
        ok: false,
        error: 'claude-sonnet is not available in this synced chat. Pick another model and send again.',
      });
      expect((await store.get(SESSION_ID))?.importOrigin?.forkedAt).toBeUndefined();
    });

    it("keeps the server's words when the model is still listed, or the list cannot be read", async () => {
      withWebList({ models: [{ id: 'claude-sonnet', name: 'Claude Sonnet' }] });
      refuse(400);
      expect(await service.send(SESSION_ID, 'new question')).toEqual({
        ok: false,
        error: 'Invalid model: "claude-sonnet" is not available (status 400)',
      });

      withWebList({ models: [], error: 'Could not load the model list from this server.' });
      refuse(400);
      expect(await service.send(SESSION_ID, 'new question')).toMatchObject({
        error: expect.stringMatching(/^Invalid model/),
      });
    });

    it('names the model when the turn settles failed with no error code and a fresh list lacks it', async () => {
      const listWebChat = withWebList({ models: [{ id: 'gpt-5', name: 'GPT-5' }] });
      await sendLinked();
      streamFor(0).write(
        frame({ type: 'delta', quest_id: 'q1', slot: 0, text: 'Your plan does not allow this model.' })
      );
      streamFor(0).write(frame({ type: 'settled', quest_id: 'q1', status: 'done', failed: true }));
      streamFor(0).write(frame('[DONE]'));
      await waitForEvent('error');

      expect(listWebChat).toHaveBeenCalledWith(true);
      const message = 'claude-sonnet is not available in this synced chat. Pick another model and send again.';
      expect(events.find(event => event.type === 'error')).toMatchObject({ messageId: 'bw-q1-r', message });
      expect((await store.get(SESSION_ID))?.messages.at(-1)).toMatchObject({ id: 'bw-q1-r', error: message });
    });

    it('keeps the reply and reads no list when a failed settle carries an error code', async () => {
      const listWebChat = withWebList({ models: [] });
      await sendLinked();
      streamFor(0).write(frame({ type: 'delta', quest_id: 'q1', slot: 0, text: 'Blocked.' }));
      streamFor(0).write(
        frame({ type: 'settled', quest_id: 'q1', status: 'done', failed: true, error_code: 'content_blocked' })
      );
      streamFor(0).write(frame('[DONE]'));
      await waitForEvent('error');

      expect(listWebChat).not.toHaveBeenCalled();
      expect(events.find(event => event.type === 'error')).toMatchObject({ message: 'Blocked.' });
    });

    it('does not read the list for a refusal that is not about the request', async () => {
      const listWebChat = withWebList({ models: [] });
      refuse(429);
      await service.send(SESSION_ID, 'new question');
      expect(listWebChat).not.toHaveBeenCalled();
    });
  });

  it('replaces a reply a sync brought in mid-turn instead of adding a second one', async () => {
    await sendLinked();
    const synced = webChat();
    synced.messages.push(
      { id: 'bw-q1-p', role: 'user', content: 'new question', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'bw-q1-r', role: 'assistant', content: 'Hel', createdAt: '2026-01-01T00:00:00.000Z' }
    );
    expect(await store.putImported(synced)).toBe('written');
    streamFor(0).write(frame({ type: 'delta', quest_id: 'q1', slot: 0, text: 'Hello' }));
    streamFor(0).write(frame('[DONE]'));
    await waitForEvent('done');

    const stored = await store.get(SESSION_ID);
    expect(stored?.messages.filter(message => message.id === 'bw-q1-r')).toHaveLength(1);
    expect(stored?.messages.at(-1)?.content).toBe('Hello');
  });

  it('shows a failed settle as an error on the reply, without forking', async () => {
    await sendLinked();
    streamFor(0).write(frame({ type: 'delta', quest_id: 'q1', slot: 0, text: 'Your plan does not allow this model.' }));
    streamFor(0).write(frame({ type: 'settled', quest_id: 'q1', status: 'done', failed: true }));
    streamFor(0).write(frame('[DONE]'));
    await waitForEvent('error');

    expect(events.find(event => event.type === 'error')).toMatchObject({
      messageId: 'bw-q1-r',
      message: 'Your plan does not allow this model.',
    });
    const stored = await store.get(SESSION_ID);
    expect(stored?.messages.at(-1)).toMatchObject({ id: 'bw-q1-r', error: 'Your plan does not allow this model.' });
    expect(stored?.importOrigin?.forkedAt).toBeUndefined();
  });

  it('shows an error frame on the reply with the server message', async () => {
    await sendLinked();
    streamFor(0).write(frame({ type: 'error', message: 'Provider overloaded' }));
    await waitForEvent('error');

    expect(events.find(event => event.type === 'error')).toMatchObject({
      messageId: 'bw-q1-r',
      message: 'Provider overloaded',
    });
    expect((await store.get(SESSION_ID))?.importOrigin?.forkedAt).toBeUndefined();
  });

  it('resolves a pre-stream refusal as a failed send and stores nothing', async () => {
    post.mockRejectedValueOnce(
      Object.assign(new Error('Request failed with status code 400'), {
        isAxiosError: true,
        response: { status: 400, data: JSON.stringify({ message: 'Unknown model' }) },
      })
    );
    const result = await service.send(SESSION_ID, 'new question');

    expect(result).toEqual({ ok: false, error: 'Unknown model (status 400)' });
    expect(events).toEqual([]);
    const stored = await store.get(SESSION_ID);
    expect(stored?.messages).toHaveLength(2);
    expect(stored?.importOrigin?.forkedAt).toBeUndefined();
  });

  it('refuses a second send while the linked turn runs, rather than queueing it', async () => {
    await sendLinked();
    const second = await service.send(SESSION_ID, 'typed ahead');

    expect(second).toMatchObject({ ok: false, busy: true });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('refuses a send while a reply in the notebook is still running on the web', async () => {
    await store.putImported(webChat({ runningSince: new Date().toISOString() }));
    const result = await service.send(SESSION_ID, 'new question');

    expect(result).toMatchObject({ ok: false, busy: true });
    expect(post).not.toHaveBeenCalled();
  });

  it('sends again once a running mark nothing renewed has lapsed', async () => {
    await store.putImported(webChat({ runningSince: new Date(Date.now() - LINKED_RUNNING_LEASE_MS).toISOString() }));

    expect(await sendLinked()).toEqual({ ok: true, messageId: 'bw-q1-r' });
  });

  it('clears the running mark once its own turn settles', async () => {
    await sendLinked();
    const synced = webChat({ runningSince: new Date().toISOString() });
    await store.putImported(synced);
    streamFor(0).write(frame('[DONE]'));
    await waitForEvent('done');

    expect((await store.get(SESSION_ID))?.importOrigin?.runningSince).toBeUndefined();
  });

  it('keeps the chat busy when the stream ends before the turn settles', async () => {
    await sendLinked();
    streamFor(0).write(frame({ type: 'delta', quest_id: 'q1', slot: 0, text: 'Hel' }));
    streamFor(0).end();
    await waitForEvent('error');

    expect(events.find(event => event.type === 'error')).toMatchObject({
      messageId: 'bw-q1-r',
      message: expect.stringContaining('dropped before the reply finished'),
    });
    const stored = await store.get(SESSION_ID);
    expect(stored?.messages.at(-1)).toMatchObject({ id: 'bw-q1-r', content: 'Hel' });
    expect(stored?.importOrigin?.runningSince).toBeDefined();
  });

  it('keeps the POST open on a Stop before the turn is named, then stops that quest', async () => {
    const sent = service.send(SESSION_ID, 'new question');
    await waitForPost();
    service.stop(SESSION_ID);
    // The route creates the quest before it answers, so cancelling the POST would orphan it.
    expect((turnPosts()[0]?.[2] as { signal: AbortSignal }).signal.aborted).toBe(false);
    streamFor(0).write(frame({ type: 'turn', quest_id: 'q1', session_id: 'nb1' }));
    await waitForEvent('done');

    expect(await sent).toMatchObject({ ok: true });
    expect(stopPosts()).toEqual([['/api/sessions/nb1/chat/stop-reply', { questId: 'q1' }]]);
    const stored = await store.get(SESSION_ID);
    expect(stored?.messages.at(-1)).toMatchObject({ id: 'bw-q1-r', stopReason: 'aborted' });
    expect(stored?.importOrigin?.runningSince).toBeUndefined();
  });

  it('refuses a relay that reached the queue anyway, leaving the synced chat as it was', async () => {
    await sendLinked();
    queue.enqueueRelay(SESSION_ID, 'relayed in', { fromSessionId: 'other', fromTitle: 'Other', hops: 1 });
    streamFor(0).write(frame({ type: 'delta', quest_id: 'q1', slot: 0, text: 'Hello' }));
    streamFor(0).write(frame('[DONE]'));
    await waitForEvent('done');

    // A relay is automated, so the server cannot take it; only the user can choose a local copy.
    await vi.waitUntil(() => queue.list(SESSION_ID).length === 0, { timeout: 2000, interval: 5 });
    expect(turnPosts()).toHaveLength(1);
    expect((await store.get(SESSION_ID))?.importOrigin?.forkedAt).toBeUndefined();
  });

  it('stops the server turn on Stop and frees the chat once the server confirms', async () => {
    await sendLinked();
    service.stop(SESSION_ID);
    await waitForEvent('done');

    expect(stopPosts()).toEqual([['/api/sessions/nb1/chat/stop-reply', { questId: 'q1' }]]);
    const stored = await store.get(SESSION_ID);
    expect(stored?.messages.at(-1)).toMatchObject({ id: 'bw-q1-r', stopReason: 'aborted' });
    expect(stored?.importOrigin?.runningSince).toBeUndefined();
  });

  it('keeps the chat busy after Stop when the server does not confirm the stop', async () => {
    stopReplyAnswer = () => Promise.reject(new Error('Network Error'));
    await sendLinked();
    service.stop(SESSION_ID);
    await waitForEvent('done');

    expect((await store.get(SESSION_ID))?.importOrigin?.runningSince).toBeDefined();
    const next = await service.send(SESSION_ID, 'next question');
    expect(next).toMatchObject({ ok: false, busy: true });
    expect(turnPosts()).toHaveLength(1);
  });

  describe('what only this machine can do', () => {
    it.each([
      ['an edit', () => service.send(SESSION_ID, 'edited', [], { replaces: 'bw-q0-p' }), 'edit'],
      ['notes', () => service.send(SESSION_ID, 'hi', [], { notes: ['look here'] }), 'notes'],
      ['a regenerate', () => service.regenerateReply(SESSION_ID), 'regenerate'],
    ])('refuses %s and leaves the synced chat untouched', async (_name, act, reason) => {
      const before = await store.get(SESSION_ID);
      const result = await act();
      expect(result).toMatchObject({ ok: false, localCopy: reason });
      expect(post).not.toHaveBeenCalled();
      expect(await store.get(SESSION_ID)).toEqual(before);
    });

    it('refuses a send on a model served from this machine', async () => {
      await store.setModel(SESSION_ID, 'local:ollama:llama3');
      expect(await service.send(SESSION_ID, 'hi')).toMatchObject({ ok: false, localCopy: 'local-model' });
      expect((await store.get(SESSION_ID))?.importOrigin?.forkedAt).toBeUndefined();
    });

    it('does not turn on Orchestrate in a synced chat', async () => {
      expect(await service.setSessionOrchestrate(SESSION_ID, true)).toBeNull();
      expect((await store.get(SESSION_ID))?.orchestrate).toBeFalsy();
    });
  });

  it('refuses a relay from another conversation up front, so the sender is told', async () => {
    const from = await store.create('claude-sonnet', { mode: 'chat', title: 'Sender' });
    const relay = (
      service as unknown as {
        relayMessage: (
          from: ChatSession,
          target: ChatSession | null,
          targetId: string,
          message: string
        ) => Promise<{ ok: boolean; reason?: string }>;
      }
    ).relayMessage.bind(service);
    const target = await store.get(SESSION_ID);
    const sender = await store.get(from.id);
    if (!sender) throw new Error('no sender');

    expect(await relay(sender, target, SESSION_ID, 'hello')).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(queue.list(SESSION_ID)).toEqual([]);
  });

  it.each([
    ['clear', () => service.clearContext(SESSION_ID)],
    ['compact', () => service.compactContext(SESSION_ID)],
  ])('refuses /%s with a local-copy offer instead of rewriting the synced history', async (_name, run) => {
    const before = await store.get(SESSION_ID);
    expect(await run()).toMatchObject({ ok: false, localCopy: 'context' });
    expect(await store.get(SESSION_ID)).toEqual(before);
  });

  describe('attachments', () => {
    const attach = async (...names: string[]) =>
      (
        await (deps.attachments as AttachmentStore).add(
          SESSION_ID,
          names.map(name => ({ source: 'bytes' as const, name, data: new TextEncoder().encode(`body of ${name}`) }))
        )
      ).attachments;

    it('uploads the files, then sends their ids with the turn and keeps them on the stored prompt', async () => {
      const upload = vi
        .fn()
        .mockResolvedValueOnce({ ok: true, id: 'file-a' })
        .mockResolvedValueOnce({ ok: true, id: 'file-b' });
      deps.uploadWebFile = upload;
      const files = await attach('a.txt', 'b.txt');

      const sent = service.send(SESSION_ID, 'read these', files);
      await waitForPost();
      streamFor(0).write(frame({ type: 'turn', quest_id: 'q1', session_id: 'nb1' }));
      expect(await sent).toEqual({ ok: true, messageId: 'bw-q1-r' });

      expect(upload).toHaveBeenCalledTimes(2);
      expect(upload.mock.calls[0][1]).toMatchObject({ name: 'a.txt', mediaType: 'text/plain' });
      expect(upload.mock.calls[0][1].bytes.toString()).toBe('body of a.txt');
      expect(turnPosts()[0][1]).toMatchObject({ message: 'read these', message_file_ids: ['file-a', 'file-b'] });
      await vi.waitUntil(async () => (await store.get(SESSION_ID))?.messages.some(m => m.id === 'bw-q1-p'));
      const prompt = (await store.get(SESSION_ID))?.messages.find(m => m.id === 'bw-q1-p');
      expect(prompt?.attachments?.map(a => a.id)).toEqual(files.map(f => f.id));
    });

    it('reports each file moving through its upload, and a cached file as already sent', async () => {
      deps.uploadWebFile = vi
        .fn()
        .mockImplementationOnce(async (_axios, _file, opts: { onState?: (s: string) => void }) => {
          for (const state of ['registering', 'uploading', 'scanning', 'done']) opts.onState?.(state);
          return { ok: true, id: 'file-a' };
        })
        .mockResolvedValueOnce({ ok: false, refusal: 'blocked', detail: 'Blocked.' })
        .mockResolvedValueOnce({ ok: true, id: 'file-b' });
      const [a, b] = await attach('a.txt', 'b.txt');
      const progress = () =>
        events.flatMap(event => (event.type === 'web-upload' ? [`${event.attachmentId}:${event.state}`] : []));

      expect(await service.send(SESSION_ID, 'read these', [a, b])).toMatchObject({ ok: false });
      expect(progress()).toEqual([`${a.id}:uploading`, `${a.id}:scanning`, `${a.id}:sent`, `${b.id}:uploading`]);

      events.length = 0;
      const retried = service.send(SESSION_ID, 'read these', [a, b]);
      await waitForPost();
      streamFor(0).write(frame({ type: 'turn', quest_id: 'q1', session_id: 'nb1' }));
      await retried;
      expect(progress()).toEqual([`${a.id}:sent`, `${b.id}:uploading`]);
    });

    it('offers a local copy naming why when an upload is refused, and sends no turn', async () => {
      deps.uploadWebFile = vi
        .fn()
        .mockResolvedValue({ ok: false, refusal: 'quota', detail: 'Your Bike4Mind storage is full.' });
      const files = await attach('a.txt');

      const result = await service.send(SESSION_ID, 'read this', files);
      expect(result).toMatchObject({ ok: false, localCopy: 'attachment' });
      if (result.ok) throw new Error('expected a refusal');
      expect(result.error).toContain('Your Bike4Mind storage is full.');
      expect(turnPosts()).toHaveLength(0);
      await vi.waitUntil(() => !service.isSessionBusy(SESSION_ID), { timeout: 2000, interval: 5 });
    });

    it('reuses an already uploaded file when the send is retried', async () => {
      const upload = vi
        .fn()
        .mockResolvedValueOnce({ ok: true, id: 'file-a' })
        .mockResolvedValueOnce({ ok: false, refusal: 'offline', detail: 'Bike4Mind could not be reached.' })
        .mockResolvedValueOnce({ ok: true, id: 'file-b' });
      deps.uploadWebFile = upload;
      const files = await attach('a.txt', 'b.txt');

      expect(await service.send(SESSION_ID, 'read these', files)).toMatchObject({ ok: false });
      const retried = service.send(SESSION_ID, 'read these', files);
      await waitForPost();
      streamFor(0).write(frame({ type: 'turn', quest_id: 'q1', session_id: 'nb1' }));
      expect(await retried).toMatchObject({ ok: true });

      expect(upload).toHaveBeenCalledTimes(3);
      expect(upload.mock.calls[2][1].name).toBe('b.txt');
      expect(turnPosts()[0][1]).toMatchObject({ message_file_ids: ['file-a', 'file-b'] });
    });

    it('resumes a file whose bytes landed before a timeout instead of uploading it again', async () => {
      const upload = vi
        .fn()
        .mockResolvedValueOnce({ ok: false, refusal: 'timeout', detail: 'Timed out.', id: 'file-a' })
        .mockResolvedValueOnce({ ok: true, id: 'file-a' });
      deps.uploadWebFile = upload;
      const files = await attach('a.txt');

      expect(await service.send(SESSION_ID, 'read this', files)).toMatchObject({ ok: false });
      const retried = service.send(SESSION_ID, 'read this', files);
      await waitForPost();
      streamFor(0).write(frame({ type: 'turn', quest_id: 'q1', session_id: 'nb1' }));
      expect(await retried).toMatchObject({ ok: true });

      expect(upload.mock.calls[0][2].existingId).toBeUndefined();
      expect(upload.mock.calls[1][2].existingId).toBe('file-a');
      expect(turnPosts()[0][1]).toMatchObject({ message_file_ids: ['file-a'] });
    });

    it('resumes a landed file even when its local bytes are gone', async () => {
      const upload = vi
        .fn()
        .mockResolvedValueOnce({ ok: false, refusal: 'cancelled', detail: 'Cancelled.', id: 'file-a' })
        .mockResolvedValueOnce({ ok: true, id: 'file-a' });
      deps.uploadWebFile = upload;
      const files = await attach('a.txt');

      expect(await service.send(SESSION_ID, 'read this', files)).toMatchObject({ ok: false });
      vi.spyOn(deps.attachments as AttachmentStore, 'read').mockResolvedValue(null);
      const retried = service.send(SESSION_ID, 'read this', files);
      await waitForPost();
      streamFor(0).write(frame({ type: 'turn', quest_id: 'q1', session_id: 'nb1' }));
      expect(await retried).toMatchObject({ ok: true });

      expect(upload).toHaveBeenCalledTimes(2);
      expect(upload.mock.calls[1][2].existingId).toBe('file-a');
      expect(turnPosts()[0][1]).toMatchObject({ message_file_ids: ['file-a'] });
    });

    it.each(['blocked', 'failed'])('deletes a landed file a %s refusal leaves unusable', async refusal => {
      deps.uploadWebFile = vi.fn().mockResolvedValue({ ok: false, refusal, detail: 'No.', id: 'file-x' });
      const remove = vi.fn().mockResolvedValue(undefined);
      deps.deleteWebFile = remove;
      expect(await service.send(SESSION_ID, 'read this', await attach('a.txt'))).toMatchObject({ ok: false });
      expect(remove).toHaveBeenCalledTimes(1);
      expect(remove.mock.calls[0][1]).toBe('file-x');
    });

    it('releases files a refused send uploaded once the next send drops them (Keep synced, then remove)', async () => {
      const upload = vi
        .fn()
        .mockResolvedValueOnce({ ok: true, id: 'file-a' })
        .mockResolvedValueOnce({ ok: false, refusal: 'cancelled', detail: 'Cancelled.', id: 'file-b' })
        .mockResolvedValueOnce({ ok: true, id: 'file-c' });
      deps.uploadWebFile = upload;
      const remove = vi.fn().mockResolvedValue(undefined);
      deps.deleteWebFile = remove;
      const [a, b] = await attach('a.txt', 'b.txt');
      const [c] = await attach('c.txt');

      expect(await service.send(SESSION_ID, 'read these', [a, b])).toMatchObject({ ok: false });
      const sent = service.send(SESSION_ID, 'read this', [c]);
      await waitForPost();
      streamFor(0).write(frame({ type: 'turn', quest_id: 'q1', session_id: 'nb1' }));
      expect(await sent).toMatchObject({ ok: true });

      expect(remove.mock.calls.map(call => call[1]).sort()).toEqual(['file-a', 'file-b']);
      expect(turnPosts()[0][1]).toMatchObject({ message_file_ids: ['file-c'] });
    });

    it('never releases a file that already went out in a turn request', async () => {
      deps.uploadWebFile = vi.fn().mockResolvedValueOnce({ ok: true, id: 'file-a' });
      const remove = vi.fn().mockResolvedValue(undefined);
      deps.deleteWebFile = remove;
      const first = service.send(SESSION_ID, 'read this', await attach('a.txt'));
      await waitForPost();
      streamFor(0).write(frame({ type: 'turn', quest_id: 'q1', session_id: 'nb1' }));
      expect(await first).toMatchObject({ ok: true });
      streamFor(0).write(frame({ type: 'settled', quest_id: 'q1', status: 'done', failed: false }));
      streamFor(0).write(frame('[DONE]'));
      await vi.waitUntil(() => !service.isSessionBusy(SESSION_ID), { timeout: 2000, interval: 5 });

      const second = service.send(SESSION_ID, 'and now this', []);
      await vi.waitUntil(() => turnPosts().length === 2, { timeout: 2000, interval: 5 });
      streamFor(1).write(frame({ type: 'turn', quest_id: 'q2', session_id: 'nb1' }));
      expect(await second).toMatchObject({ ok: true });
      expect(remove).not.toHaveBeenCalled();
    });

    it('refuses files with no message, since the web turn needs text', async () => {
      const upload = vi.fn();
      deps.uploadWebFile = upload;
      const result = await service.send(SESSION_ID, '   ', await attach('a.txt'));
      expect(result).toEqual({ ok: false, error: 'Add a message to send files to the web chat.' });
      expect(upload).not.toHaveBeenCalled();
    });

    it('hands the send back when Stop lands during the upload', async () => {
      let started: () => void = () => undefined;
      const uploading = new Promise<void>(resolve => (started = resolve));
      deps.uploadWebFile = vi.fn().mockImplementation(
        (_axios, _file, opts: { signal: AbortSignal }) =>
          new Promise(resolve => {
            started();
            opts.signal.addEventListener('abort', () =>
              resolve({ ok: false, refusal: 'cancelled', detail: 'The upload was cancelled.' })
            );
          })
      );
      const sent = service.send(SESSION_ID, 'read this', await attach('a.txt'));
      await uploading;
      service.stop(SESSION_ID);

      expect(await sent).toEqual({ ok: false, error: 'Upload cancelled.' });
      expect(turnPosts()).toHaveLength(0);
    });
  });

  describe('continueAsLocalCopy', () => {
    it('copies the history into a new local chat and leaves the synced one as it was', async () => {
      const before = await store.get(SESSION_ID);
      const result = await service.continueAsLocalCopy(SESSION_ID);
      if (!result.ok) throw new Error(result.error);

      expect(result.session.id).not.toBe(SESSION_ID);
      const copy = await store.get(result.session.id);
      expect(copy).toMatchObject({ title: 'Notebook (local copy)', model: 'claude-sonnet', mode: 'chat' });
      expect(copy?.importOrigin).toBeUndefined();
      expect(copy?.messages).toEqual(before?.messages);
      expect(await store.get(SESSION_ID)).toEqual(before);
    });

    it("gives the copy its own copy of the refused send's files", async () => {
      const attachmentStore = deps.attachments as AttachmentStore;
      const [attachment] = (
        await attachmentStore.add(SESSION_ID, [
          { source: 'bytes', name: 'packing.txt', data: new TextEncoder().encode('passport') },
        ])
      ).attachments;
      deps.uploadWebFile = vi.fn().mockResolvedValue({ ok: false, refusal: 'blocked', detail: 'Blocked.' });
      const refused = await service.send(SESSION_ID, 'check this', [attachment]);
      expect(refused).toMatchObject({ ok: false, localCopy: 'attachment' });

      const result = await service.continueAsLocalCopy(SESSION_ID, [attachment.id]);
      if (!result.ok) throw new Error(result.error);
      expect((await attachmentStore.read(result.session.id, attachment.id))?.toString()).toBe('passport');
    });

    it('removes the files a refused send already uploaded once they move to a local copy', async () => {
      const attachmentStore = deps.attachments as AttachmentStore;
      const [a, b] = (
        await attachmentStore.add(SESSION_ID, [
          { source: 'bytes', name: 'a.txt', data: new TextEncoder().encode('a') },
          { source: 'bytes', name: 'b.txt', data: new TextEncoder().encode('b') },
        ])
      ).attachments;
      deps.uploadWebFile = vi
        .fn()
        .mockResolvedValueOnce({ ok: true, id: 'file-a' })
        .mockResolvedValueOnce({ ok: false, refusal: 'too-large', detail: 'Too large.' });
      const remove = vi.fn().mockResolvedValue(undefined);
      deps.deleteWebFile = remove;
      expect(await service.send(SESSION_ID, 'check these', [a, b])).toMatchObject({
        ok: false,
        localCopy: 'attachment',
      });

      const result = await service.continueAsLocalCopy(SESSION_ID, [a.id, b.id]);
      if (!result.ok) throw new Error(result.error);
      expect(remove).toHaveBeenCalledTimes(1);
      expect(remove.mock.calls[0][1]).toBe('file-a');
    });

    it('lets the copy do what the synced chat refused, on the local path', async () => {
      const result = await service.continueAsLocalCopy(SESSION_ID);
      if (!result.ok) throw new Error(result.error);
      const edited = await service.send(result.session.id, 'edited', [], { replaces: 'bw-q0-p' });
      expect(edited).toMatchObject({ ok: true });
      expect(turnPosts().some(call => call[0] === '/api/v1/turns')).toBe(false);
      expect((await store.get(SESSION_ID))?.messages.map(message => message.id)).toEqual(['bw-q0-p', 'bw-q0-r']);
    });

    it('waits while a reply in the notebook is still being written', async () => {
      await store.putImported(webChat({ runningSince: new Date().toISOString() }));
      expect(await service.continueAsLocalCopy(SESSION_ID)).toEqual({
        ok: false,
        error: 'Wait for the reply to finish, then try again.',
      });
    });

    it('refuses a chat that is not synced', async () => {
      await store.appendMessage(SESSION_ID, {
        id: 'local-message',
        role: 'user',
        content: 'Continued locally',
        createdAt: new Date().toISOString(),
      });
      expect(await service.continueAsLocalCopy(SESSION_ID)).toEqual({
        ok: false,
        error: 'This conversation is not synced with the web.',
      });
    });
  });
});
