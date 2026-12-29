// The chat IPC registrations, one describe per module, kept in one file because every test file pays its own import and setup.
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IpcMain } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '@shared/ipc';
import { markdownToDocx } from './markdownToDocx';
import { ComposerDraftStore } from './ComposerDraftStore';
import { registerComposerDraftsIpc, SESSION_ID_MAX_LENGTH } from './composerDraftsIpc';
import { LocalContextPreference } from './LocalContextPreference';
import { registerLocalContextIpc } from './localContextIpc';
import { inheritancePolicy } from '@shared/orchestration';
import { registerOrchestrationIpc } from './orchestrationIpc';
import type { ChatReplyExportResult, ChatSession, ChatSessionExportResult, ChatSessionSummary } from '@shared/chat';
import { withSourcesBlock } from '@shared/replySources';
import { numberTurnSources } from '@shared/webSearch';
import { registerSessionCreateIpc, type SessionCreation } from './sessionCreateIpc';
import { registerSessionExportIpc } from './sessionExportIpc';
import { readZipEntry } from './zipEntry.testUtil';
import { registerSessionOrchestrateIpc } from './sessionOrchestrateIpc';
import { SIDEBAR_SESSION_ID_MAX_LENGTH } from '@shared/sidebarSections';
import { placeNewSession, registerSidebarIpc } from './sidebarIpc';
import type { SidebarSectionStore } from './SidebarSectionStore';
import { SpawnLocationPreference } from './SpawnLocationPreference';
import { registerSpawnLocationIpc } from './spawnLocationIpc';

vi.mock('./markdownToDocx', async importOriginal => {
  const actual = await importOriginal<typeof import('./markdownToDocx')>();
  return { ...actual, markdownToDocx: vi.fn(actual.markdownToDocx) };
});

describe('composerDraftsIpc', () => {
  type Handler = Parameters<IpcMain['handle']>[1];

  async function setup(
    known: string[] = ['s1'],
    isKnownSession = async (sessionId: string) => known.includes(sessionId)
  ) {
    const handlers = new Map<string, Handler>();
    const store = new ComposerDraftStore(join(await mkdtemp(join(tmpdir(), 'composer-drafts-ipc-')), 'drafts.json'));
    registerComposerDraftsIpc(
      { handle: (channel: string, handler: Handler) => void handlers.set(channel, handler) },
      store,
      store.load(),
      isKnownSession
    );
    const call = (channel: string, ...args: unknown[]) =>
      handlers.get(channel)?.({} as Parameters<Handler>[0], ...args);
    return { store, call };
  }

  describe('registerComposerDraftsIpc', () => {
    it('saves, lists and clears a known conversation draft', async () => {
      const { call } = await setup();
      await call(IPC_CHANNELS.composerDraftsSave, 's1', 'hello');
      expect(await call(IPC_CHANNELS.composerDraftsList)).toEqual({ s1: 'hello' });
      await call(IPC_CHANNELS.composerDraftsSave, 's1', '');
      expect(await call(IPC_CHANNELS.composerDraftsList)).toEqual({});
    });

    it('ignores unknown conversations, such as a new conversation not created yet, and malformed arguments', async () => {
      const { store, call } = await setup();
      await call(IPC_CHANNELS.composerDraftsSave, 'draft-123', 'not a session yet');
      await call(IPC_CHANNELS.composerDraftsSave, 's1', 42);
      await call(IPC_CHANNELS.composerDraftsSave, { id: 's1' }, 'text');
      await call(IPC_CHANNELS.composerDraftsSave, 'x'.repeat(SESSION_ID_MAX_LENGTH + 1), 'text');
      expect(store.all()).toEqual({});
    });

    it('accepts a known id of exactly the maximum length', async () => {
      const id = 'x'.repeat(SESSION_ID_MAX_LENGTH);
      const { store, call } = await setup([id]);
      await call(IPC_CHANNELS.composerDraftsSave, id, 'text');
      expect(store.all()).toEqual({ [id]: 'text' });
    });

    it('applies saves in the order they arrive, even when a session lookup is slow', async () => {
      let lookups = 0;
      const { store, call } = await setup([], async () => {
        lookups += 1;
        // The first keystroke's lookup finishes last.
        await new Promise(resolve => setTimeout(resolve, lookups === 1 ? 20 : 0));
        return true;
      });
      await Promise.all([
        call(IPC_CHANNELS.composerDraftsSave, 's1', 'h'),
        call(IPC_CHANNELS.composerDraftsSave, 's1', 'he'),
        call(IPC_CHANNELS.composerDraftsSave, 's1', 'hey'),
      ]);
      expect(store.all()).toEqual({ s1: 'hey' });
      // Once a draft is stored, later keystrokes skip the lookup.
      expect(lookups).toBe(1);
    });
  });
});

describe('localContextIpc', () => {
  async function setup() {
    const file = join(await mkdtemp(join(tmpdir(), 'b4m-local-context-ipc-')), 'local-context.json');
    const forget = vi.fn();
    const broadcast = vi.fn();
    const fit = vi.fn(async () => ({ 262144: ['qwen3:8b'] }));
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    registerLocalContextIpc(
      {
        handle: (channel: string, listener: (...args: never[]) => unknown) =>
          void handlers.set(channel, listener as never),
      },
      { preference: new LocalContextPreference(file), forget, fit, broadcast }
    );
    const call = (channel: string, ...args: unknown[]) => handlers.get(channel)?.({ sender: {} }, ...args);
    return { file, forget, fit, broadcast, call };
  }

  describe('registerLocalContextIpc', () => {
    it('saves a fixed size and makes every model size itself again', async () => {
      const { file, forget, broadcast, call } = await setup();
      expect(await call(IPC_CHANNELS.chatSetLocalContext, { mode: 'fixed', tokens: 65536 })).toEqual({
        mode: 'fixed',
        tokens: 65536,
      });
      expect(forget).toHaveBeenCalledOnce();
      expect(broadcast).toHaveBeenCalledExactlyOnceWith({ mode: 'fixed', tokens: 65536 });
      expect(await call(IPC_CHANNELS.chatGetLocalContext)).toEqual({ mode: 'fixed', tokens: 65536 });
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ mode: 'fixed', tokens: 65536 });
    });

    it.each([
      null,
      'fixed',
      42,
      { mode: 'fixed', tokens: 1234 },
      { mode: 'fixed', tokens: '65536' },
      { mode: 'turbo' },
    ])('reads garbage from the renderer as Auto: %j', async input => {
      const { forget, call } = await setup();
      expect(await call(IPC_CHANNELS.chatSetLocalContext, input)).toEqual({ mode: 'auto' });
      expect(await call(IPC_CHANNELS.chatGetLocalContext)).toEqual({ mode: 'auto' });
      expect(forget).toHaveBeenCalledOnce();
    });

    it('answers which sizes may not fit', async () => {
      const { fit, call } = await setup();
      expect(await call(IPC_CHANNELS.chatGetLocalContextFit)).toEqual({ 262144: ['qwen3:8b'] });
      expect(fit).toHaveBeenCalledOnce();
    });
  });
});

describe('orchestrationIpc', () => {
  it('validates the role policy at the renderer boundary', async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const service = {
      getRolePolicy: vi.fn(async () => inheritancePolicy()),
      setRolePolicy: vi.fn(async () => inheritancePolicy()),
    };
    registerOrchestrationIpc(
      {
        handle: (channel, listener) => {
          handlers.set(channel, listener as (...args: unknown[]) => unknown);
        },
      },
      service
    );
    const call = (channel: string, ...args: unknown[]) => handlers.get(channel)?.({}, ...args);
    const policy = inheritancePolicy();
    await call(IPC_CHANNELS.chatSetRolePolicy, policy);
    expect(service.setRolePolicy).toHaveBeenLastCalledWith(policy);
    expect(() => call(IPC_CHANNELS.chatSetRolePolicy, { ...policy, version: 2 })).toThrow();
    expect(service.setRolePolicy).toHaveBeenCalledTimes(1);
  });
});

describe('sessionCreateIpc', () => {
  const created = { id: 'fresh', title: 'fresh' } as ChatSessionSummary;
  const placed = { sections: [{ id: 's1', name: 'Work' }], assignments: { fresh: 's1' } };

  function setup(overrides: Partial<SessionCreation> = {}) {
    const creation: SessionCreation = {
      createSession: vi.fn(() => Promise.resolve(created)),
      place: vi.fn(() => Promise.resolve({ sections: placed, failed: false })),
      ...overrides,
    };
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    registerSessionCreateIpc(
      {
        handle: (channel: string, listener: (...args: never[]) => unknown) =>
          void handlers.set(channel, listener as never),
      },
      creation
    );
    const call = (channel: string, ...args: unknown[]) => handlers.get(channel)?.({}, ...args);
    return { creation, call };
  }

  describe('session create IPC handlers', () => {
    it('files a new Chat session in the requested section and answers the sidebar state', async () => {
      const { creation, call } = setup();

      await expect(call(IPC_CHANNELS.chatCreateSession, { sectionId: 's1' })).resolves.toEqual({
        session: created,
        sidebarSections: placed,
      });

      expect(creation.place).toHaveBeenCalledWith('fresh', 's1');
    });

    it('creates a Chat session without a section when none is asked for', async () => {
      const { creation, call } = setup();

      await call(IPC_CHANNELS.chatCreateSession);

      expect(creation.place).toHaveBeenCalledWith('fresh', undefined);
    });

    it('still answers the session when its section could not be saved', async () => {
      const { call } = setup({ place: vi.fn(() => Promise.resolve({ failed: true })) });

      await expect(call(IPC_CHANNELS.chatCreateSession, { sectionId: 's1' })).resolves.toEqual({
        session: created,
        placementFailed: true,
      });
    });
  });
});

describe('sessionExportIpc', () => {
  const SESSION = {
    id: 'session-1',
    title: 'A/B notes',
    model: 'test-model',
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    mode: 'chat',
    messages: [{ id: 'm1', role: 'user', content: 'hello there', createdAt: '2026-10-01T00:00:00.000Z' }],
  } as unknown as ChatSession;

  const FETCH = { name: 'web_fetch', status: 'done', preview: 'Source [1]: https://www.example.com/a\nBody' };
  const REPLY_SESSION = {
    ...SESSION,
    id: 'session-2',
    messages: [
      ...SESSION.messages,
      { id: 'r1', role: 'assistant', content: 'Fast [1].', toolCalls: [FETCH], createdAt: '2026-10-01T00:00:01.000Z' },
      { id: 'r2', role: 'assistant', content: '# Plain\n\n- one', createdAt: '2026-10-01T00:00:02.000Z' },
      { id: 'r3', role: 'assistant', content: '  \n', createdAt: '2026-10-01T00:00:03.000Z' },
    ],
  } as unknown as ChatSession;

  async function setup() {
    const directory = await mkdtemp(join(tmpdir(), 'b4m-session-export-'));
    const deps = {
      sessions: {
        get: vi.fn(async (id: string) => [SESSION, REPLY_SESSION].find(session => session.id === id) ?? null),
      },
      pickSavePath: vi.fn(async (_sender: unknown, _options: unknown): Promise<string | null> => null),
      writeFile: vi.fn(async (_path: string, _content: string | Buffer) => {}),
      downloadsDirectory: () => join(directory, 'Downloads'),
      reveal: vi.fn((_path: string) => {}),
      logError: vi.fn((_message: string, _error: unknown) => {}),
    };
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    registerSessionExportIpc(
      {
        handle: (channel: string, listener: (...args: never[]) => unknown) =>
          void handlers.set(channel, listener as never),
      },
      deps
    );
    const exportSession = (sessionId: unknown, format: unknown = 'md') =>
      handlers.get(IPC_CHANNELS.chatExportSession)!(
        { sender: {} },
        sessionId,
        format
      ) as Promise<ChatSessionExportResult>;
    const revealExport = (path: unknown) => handlers.get(IPC_CHANNELS.chatRevealExport)!({}, path) as void;
    const sessionMarkdown = (sessionId: unknown) =>
      handlers.get(IPC_CHANNELS.chatSessionMarkdown)!({}, sessionId) as Promise<string>;
    const exportReply = (sessionId: unknown, messageId: unknown) =>
      handlers.get(IPC_CHANNELS.chatExportReply)!(
        { sender: {} },
        sessionId,
        messageId
      ) as Promise<ChatReplyExportResult>;
    return { directory, deps, exportSession, exportReply, revealExport, sessionMarkdown };
  }

  describe('chat:export-session', () => {
    let ctx: Awaited<ReturnType<typeof setup>>;
    beforeEach(async () => {
      ctx = await setup();
    });

    it.each([
      ['docx', 'Word document'],
      ['html', 'Web page'],
      ['md', 'Markdown'],
      ['txt', 'Plain text'],
      ['json', 'JSON'],
    ] as const)(
      'offers only the %s filter, a sanitized name in Downloads and a titled dialog',
      async (format, name) => {
        await ctx.exportSession(SESSION.id, format);
        expect(ctx.deps.pickSavePath).toHaveBeenCalledWith(expect.anything(), {
          title: 'Export "A/B notes"',
          defaultPath: join(ctx.directory, 'Downloads', `A-B notes.${format}`),
          filters: [{ name, extensions: [format] }],
        });
      }
    );

    it('writes nothing and reports not saved when the dialog is cancelled', async () => {
      await expect(ctx.exportSession(SESSION.id)).resolves.toEqual({ saved: false });
      expect(ctx.deps.writeFile).not.toHaveBeenCalled();
    });

    it('writes the renderer view of the record as JSON', async () => {
      ctx.deps.pickSavePath.mockResolvedValueOnce('/x/out.json');
      await expect(ctx.exportSession(SESSION.id, 'json')).resolves.toEqual({ saved: true, path: '/x/out.json' });
      const [, content] = ctx.deps.writeFile.mock.calls[0];
      expect(JSON.parse(content as string)).toEqual(SESSION);
    });

    it('writes Markdown and plain text as strings, HTML as a page, and Word as a zip', async () => {
      ctx.deps.pickSavePath.mockResolvedValue('/x/out');
      await ctx.exportSession(SESSION.id, 'md');
      await ctx.exportSession(SESSION.id, 'txt');
      await ctx.exportSession(SESSION.id, 'html');
      await ctx.exportSession(SESSION.id, 'docx');
      const [md, txt, html, docx] = ctx.deps.writeFile.mock.calls.map(([, content]) => content);
      expect((md as string).startsWith('# A/B notes\n')).toBe(true);
      expect(md).toContain('## User\n\nhello there');
      expect(txt).toContain('A/B notes\n\nCreated 2026-10-01');
      expect(txt).not.toContain('#');
      expect(html).toContain('<h1>A/B notes</h1>');
      expect(html).toContain('<p>hello there</p>');
      expect(Buffer.isBuffer(docx)).toBe(true);
      expect((docx as Buffer).subarray(0, 2).toString()).toBe('PK');
    });

    it('rejects an unknown session, a malformed id, an unknown format, and a failed write', async () => {
      await expect(ctx.exportSession('missing')).rejects.toThrow('no longer exists');
      await expect(ctx.exportSession(42)).rejects.toThrow('Not a notebook id');
      await expect(ctx.exportSession('../etc')).rejects.toThrow('Not a notebook id');
      await expect(ctx.exportSession(SESSION.id, 'pdf')).rejects.toThrow('Not an export format');
      await expect(ctx.exportSession(SESSION.id, null)).rejects.toThrow('Not an export format');
      expect(ctx.deps.pickSavePath).not.toHaveBeenCalled();

      ctx.deps.pickSavePath.mockResolvedValueOnce('/x/notes.md');
      ctx.deps.writeFile.mockRejectedValueOnce(new Error('disk full'));
      await expect(ctx.exportSession(SESSION.id)).rejects.toThrow('disk full');
    });
  });

  describe('chat:export-reply', () => {
    let ctx: Awaited<ReturnType<typeof setup>>;
    beforeEach(async () => {
      ctx = await setup();
    });

    it.each([
      ['a bad session id', '../x', 'r1', 'Not a notebook id.'],
      ['a non-string message id', 'session-2', 7, 'Not a message id.'],
      ['an empty message id', 'session-2', '', 'Not a message id.'],
      ['an oversize message id', 'session-2', 'r'.repeat(201), 'Not a message id.'],
      ['an unknown session', 'session-9', 'r1', 'That notebook no longer exists.'],
      ['an unknown message', 'session-2', 'nope', 'Not a reply in this notebook.'],
      ['a user message', 'session-2', 'm1', 'Not a reply in this notebook.'],
      ['an empty reply', 'session-2', 'r3', 'That reply is empty.'],
    ])('rejects %s without opening a dialog', async (_case, sessionId, messageId, message) => {
      await expect(ctx.exportReply(sessionId, messageId)).rejects.toThrow(message);
      expect(ctx.deps.pickSavePath).not.toHaveBeenCalled();
      expect(ctx.deps.logError).toHaveBeenCalledOnce();
    });

    it('logs a store read or save dialog that throws before anything is written', async () => {
      ctx.deps.sessions.get.mockRejectedValueOnce(new Error('store unreadable'));
      await expect(ctx.exportReply('session-2', 'r1')).rejects.toThrow('store unreadable');
      ctx.deps.pickSavePath.mockRejectedValueOnce(new Error('no window'));
      await expect(ctx.exportReply('session-2', 'r1')).rejects.toThrow('no window');
      expect(ctx.deps.logError).toHaveBeenCalledTimes(2);
      expect(ctx.deps.writeFile).not.toHaveBeenCalled();
    });

    it('offers Markdown then Word under a reply name in Downloads', async () => {
      await expect(ctx.exportReply('session-2', 'r2')).resolves.toEqual({ saved: false });
      expect(ctx.deps.writeFile).not.toHaveBeenCalled();
      expect(ctx.deps.pickSavePath).toHaveBeenCalledWith(expect.anything(), {
        title: 'Export reply',
        defaultPath: join(ctx.directory, 'Downloads', 'A-B notes - reply.md'),
        filters: [
          { name: 'Markdown', extensions: ['md'] },
          { name: 'Word document', extensions: ['docx'] },
        ],
      });
    });

    it('writes the Copy text, Sources block included, to a .md path and makes it revealable', async () => {
      ctx.deps.pickSavePath.mockResolvedValueOnce('/x/reply.md');
      await expect(ctx.exportReply('session-2', 'r1')).resolves.toEqual({ saved: true, path: '/x/reply.md' });
      const [path, content] = ctx.deps.writeFile.mock.calls[0];
      expect(path).toBe('/x/reply.md');
      expect(content).toBe(withSourcesBlock('Fast [1].', numberTurnSources([FETCH])));
      expect(content).toContain('\n\nSources:\n[1] ');
      ctx.revealExport('/x/reply.md');
      expect(ctx.deps.reveal).toHaveBeenCalledWith('/x/reply.md');
    });

    it('writes an uncited reply as its plain content', async () => {
      ctx.deps.pickSavePath.mockResolvedValueOnce('/x/plain.md');
      await ctx.exportReply('session-2', 'r2');
      expect(ctx.deps.writeFile.mock.calls[0][1]).toBe('# Plain\n\n- one');
    });

    it('writes Word for a .DOCX path, keeping the picked name', async () => {
      ctx.deps.pickSavePath.mockResolvedValueOnce('/x/Reply.DOCX');
      await expect(ctx.exportReply('session-2', 'r2')).resolves.toEqual({ saved: true, path: '/x/Reply.DOCX' });
      const [path, content] = ctx.deps.writeFile.mock.calls[0];
      expect(path).toBe('/x/Reply.DOCX');
      expect(Buffer.isBuffer(content)).toBe(true);
      expect((content as Buffer).subarray(0, 2).toString()).toBe('PK');
    });

    it('carries the Sources block into a cited reply saved as Word', async () => {
      ctx.deps.pickSavePath.mockResolvedValueOnce('/x/cited.docx');
      await ctx.exportReply('session-2', 'r1');
      const xml = readZipEntry(ctx.deps.writeFile.mock.calls[0][1] as Buffer, 'word/document.xml');
      expect(xml).toContain('Sources:');
      expect(xml).toContain('https://www.example.com/a');
    });

    it('saves Markdown for a path with another or no extension', async () => {
      for (const path of ['/x/reply.txt', '/x/reply']) {
        ctx.deps.pickSavePath.mockResolvedValueOnce(path);
        await expect(ctx.exportReply('session-2', 'r2')).resolves.toEqual({ saved: true, path });
      }
      expect(ctx.deps.writeFile.mock.calls.map(call => call[1])).toEqual(['# Plain\n\n- one', '# Plain\n\n- one']);
    });

    it('reports a Markdown write failure as failed md', async () => {
      ctx.deps.pickSavePath.mockResolvedValueOnce('/x/reply.md');
      ctx.deps.writeFile.mockRejectedValueOnce(new Error('disk full'));
      await expect(ctx.exportReply('session-2', 'r2')).resolves.toEqual({ saved: false, failed: 'md' });
      expect(ctx.deps.logError).toHaveBeenCalledOnce();
    });

    it('shares the revealable-path limit with session exports', async () => {
      ctx.deps.pickSavePath.mockResolvedValueOnce('/x/reply.md');
      await ctx.exportReply('session-2', 'r2');
      for (let index = 0; index < 20; index += 1) {
        ctx.deps.pickSavePath.mockResolvedValueOnce(`/x/${index}.md`);
        await ctx.exportSession(SESSION.id);
      }
      expect(() => ctx.revealExport('/x/reply.md')).toThrow('Not an exported file');
    });

    it('reports a docx failure and writes nothing when the converter throws', async () => {
      vi.mocked(markdownToDocx).mockRejectedValueOnce(new Error('bad zip'));
      ctx.deps.pickSavePath.mockResolvedValueOnce('/x/reply.docx');
      await expect(ctx.exportReply('session-2', 'r2')).resolves.toEqual({ saved: false, failed: 'docx' });
      expect(ctx.deps.writeFile).not.toHaveBeenCalled();
      expect(ctx.deps.logError).toHaveBeenCalledOnce();
    });

    it('reports the failed format and logs when the write throws', async () => {
      ctx.deps.pickSavePath.mockResolvedValueOnce('/x/reply.docx');
      ctx.deps.writeFile.mockRejectedValueOnce(new Error('disk full'));
      await expect(ctx.exportReply('session-2', 'r2')).resolves.toEqual({ saved: false, failed: 'docx' });
      expect(ctx.deps.logError).toHaveBeenCalledOnce();
      expect(() => ctx.revealExport('/x/reply.docx')).toThrow();
    });
  });

  describe('chat:reveal-export', () => {
    it('reveals a path this handler saved and refuses any other', async () => {
      const ctx = await setup();
      ctx.deps.pickSavePath.mockResolvedValueOnce('/x/notes.md');
      await ctx.exportSession(SESSION.id);
      ctx.revealExport('/x/notes.md');
      expect(ctx.deps.reveal).toHaveBeenCalledWith('/x/notes.md');
      expect(() => ctx.revealExport('/etc/passwd')).toThrow('Not an exported file');
      expect(() => ctx.revealExport(7)).toThrow('Not an exported file');
      expect(ctx.deps.reveal).toHaveBeenCalledTimes(1);
    });

    it('forgets the oldest saved paths past its limit', async () => {
      const ctx = await setup();
      for (let index = 0; index < 21; index += 1) {
        ctx.deps.pickSavePath.mockResolvedValueOnce(`/x/${index}.md`);
        await ctx.exportSession(SESSION.id);
      }
      expect(() => ctx.revealExport('/x/0.md')).toThrow('Not an exported file');
      ctx.revealExport('/x/20.md');
      expect(ctx.deps.reveal).toHaveBeenCalledWith('/x/20.md');
    });
    it('treats a path saved again as the newest', async () => {
      const ctx = await setup();
      ctx.deps.pickSavePath.mockResolvedValueOnce('/x/0.md');
      await ctx.exportSession(SESSION.id);
      for (let index = 1; index < 20; index += 1) {
        ctx.deps.pickSavePath.mockResolvedValueOnce(`/x/${index}.md`);
        await ctx.exportSession(SESSION.id);
      }
      ctx.deps.pickSavePath.mockResolvedValueOnce('/x/0.md');
      await ctx.exportSession(SESSION.id);
      ctx.deps.pickSavePath.mockResolvedValueOnce('/x/20.md');
      await ctx.exportSession(SESSION.id);
      ctx.revealExport('/x/0.md');
      expect(ctx.deps.reveal).toHaveBeenCalledWith('/x/0.md');
      expect(() => ctx.revealExport('/x/1.md')).toThrow('Not an exported file');
    });
  });

  describe('chat:session-markdown', () => {
    it('returns the same Markdown the .md export writes', async () => {
      const ctx = await setup();
      ctx.deps.pickSavePath.mockResolvedValueOnce('/x/notes.md');
      await ctx.exportSession(SESSION.id, 'md');
      await expect(ctx.sessionMarkdown(SESSION.id)).resolves.toBe(ctx.deps.writeFile.mock.calls[0][1]);
      await expect(ctx.sessionMarkdown('missing')).rejects.toThrow('no longer exists');
      await expect(ctx.sessionMarkdown('../etc')).rejects.toThrow('Not a notebook id');
    });
  });
});

describe('sessionOrchestrateIpc', () => {
  function setup() {
    const summary = { id: 's1', orchestrate: true } as ChatSessionSummary;
    const setSessionOrchestrate = vi.fn(() => Promise.resolve(summary));
    const raiseRunBudget = vi.fn(() => Promise.resolve({ ok: true as const, resumed: 1 }));
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    registerSessionOrchestrateIpc(
      {
        handle: (channel: string, listener: (...args: never[]) => unknown) =>
          void handlers.set(channel, listener as never),
      },
      { setSessionOrchestrate, raiseRunBudget }
    );
    const call = (...args: unknown[]) => handlers.get(IPC_CHANNELS.chatSetSessionOrchestrate)?.({}, ...args);
    const raise = (...args: unknown[]) => handlers.get(IPC_CHANNELS.chatRaiseRunBudget)?.({}, ...args);
    return { summary, setSessionOrchestrate, raiseRunBudget, call, raise };
  }

  describe('session orchestrate IPC handler', () => {
    it('passes a boolean through to the service', async () => {
      const { summary, setSessionOrchestrate, call } = setup();

      expect(await call('s1', true)).toBe(summary);
      await call('s1', false);

      expect(setSessionOrchestrate.mock.calls).toEqual([
        ['s1', true],
        ['s1', false],
      ]);
    });

    it('answers null and writes nothing for a value that is not a boolean, or an id that is not a string', async () => {
      const { setSessionOrchestrate, call } = setup();

      const answers = await Promise.all([
        call('s1', 'true'),
        call('s1', 1),
        call('s1', undefined),
        call('s1', null),
        call(42, true),
      ]);

      expect(answers).toEqual([null, null, null, null, null]);
      expect(setSessionOrchestrate).not.toHaveBeenCalled();
    });

    it('passes a positive whole budget through and refuses any other', async () => {
      const { summary, setSessionOrchestrate, call } = setup();

      expect(await call('s1', true, 500)).toBe(summary);
      expect(await Promise.all([call('s1', true, 0), call('s1', true, 1.5), call('s1', true, '500')])).toEqual([
        null,
        null,
        null,
      ]);

      expect(setSessionOrchestrate.mock.calls).toEqual([['s1', true, 500]]);
    });

    it('raises a run budget only for a positive whole number of credits', async () => {
      const { raiseRunBudget, raise } = setup();

      expect(await raise('s1', 2000)).toEqual({ ok: true, resumed: 1 });
      expect(await raise('s1', -5)).toEqual({ ok: false, error: 'Enter a whole number of credits.' });
      expect(await raise(7, 2000)).toEqual({ ok: false, error: 'Enter a whole number of credits.' });

      expect(raiseRunBudget.mock.calls).toEqual([['s1', 2000]]);
    });
  });
});

describe('sidebarIpc', () => {
  const current = { sections: [{ id: 's1', name: 'Work' }], assignments: {} };

  function setup(known: (sessionId: string) => boolean = () => true) {
    const store = {
      read: vi.fn(() => Promise.resolve(current)),
      create: vi.fn(() => Promise.resolve(current)),
      rename: vi.fn(() => Promise.resolve(current)),
      remove: vi.fn(() => Promise.resolve(current)),
      move: vi.fn(() => Promise.resolve(current)),
    };
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    registerSidebarIpc(
      {
        handle: (channel: string, listener: (...args: never[]) => unknown) =>
          void handlers.set(channel, listener as never),
      },
      store as unknown as SidebarSectionStore,
      sessionId => Promise.resolve(known(sessionId))
    );
    const call = (channel: string, ...args: unknown[]) => handlers.get(channel)?.({}, ...args);
    return { store, call };
  }

  describe('sidebar IPC handlers', () => {
    it('answers a non-string argument with the current state and writes nothing', async () => {
      const { store, call } = setup();

      const answers = await Promise.all([
        call(IPC_CHANNELS.sidebarCreateSection, 42),
        call(IPC_CHANNELS.sidebarRenameSection, 'a', {}),
        call(IPC_CHANNELS.sidebarRenameSection, null, 'x'),
        call(IPC_CHANNELS.sidebarDeleteSection, 7),
        call(IPC_CHANNELS.sidebarMoveSession, 1, 'a'),
        call(IPC_CHANNELS.sidebarMoveSession, 'a', 5),
      ]);

      expect(answers).toEqual(answers.map(() => current));
      expect(store.create).not.toHaveBeenCalled();
      expect(store.rename).not.toHaveBeenCalled();
      expect(store.remove).not.toHaveBeenCalled();
      expect(store.move).not.toHaveBeenCalled();
      expect(store.read).toHaveBeenCalledTimes(answers.length);
    });

    it('passes valid arguments through, including a null section on move', async () => {
      const { store, call } = setup();

      await call(IPC_CHANNELS.sidebarCreateSection, 'Work', 5);
      await call(IPC_CHANNELS.sidebarMoveSession, 'a', null);

      expect(store.create).toHaveBeenCalledWith('Work', undefined);
      expect(store.move).toHaveBeenCalledWith('a', null);
    });

    it('refuses a session id over the length cap', async () => {
      const { store, call } = setup();
      const long = 'x'.repeat(SIDEBAR_SESSION_ID_MAX_LENGTH + 1);

      expect(await call(IPC_CHANNELS.sidebarMoveSession, long, 's1')).toBe(current);
      await call(IPC_CHANNELS.sidebarCreateSection, 'Work', long);

      expect(store.move).not.toHaveBeenCalled();
      expect(store.create).toHaveBeenCalledWith('Work', undefined);
    });
    it('assigns only sessions that exist, but still lets any id leave its section', async () => {
      const { store, call } = setup(sessionId => sessionId === 'real');

      expect(await call(IPC_CHANNELS.sidebarMoveSession, 'made-up', 's1')).toBe(current);
      await call(IPC_CHANNELS.sidebarCreateSection, 'Work', 'made-up');
      await call(IPC_CHANNELS.sidebarMoveSession, 'made-up', null);
      await call(IPC_CHANNELS.sidebarMoveSession, 'real', 's1');

      expect(store.create).toHaveBeenCalledWith('Work', undefined);
      expect(store.move.mock.calls).toEqual([
        ['made-up', null],
        ['real', 's1'],
      ]);
    });
  });

  describe('placeNewSession', () => {
    it('moves the new session into the section asked for and answers the state', async () => {
      const placed = { sections: current.sections, assignments: { fresh: 's1' } };
      const store = { move: vi.fn(() => Promise.resolve(placed)) };
      const onError = vi.fn();

      await expect(placeNewSession(store, 'fresh', 's1', onError)).resolves.toEqual({
        sections: placed,
        failed: false,
      });

      expect(store.move).toHaveBeenCalledWith('fresh', 's1');
      expect(onError).not.toHaveBeenCalled();
    });

    it.each([undefined, null, 42, {}])('writes nothing when the section is %j', async sectionId => {
      const store = { move: vi.fn(() => Promise.resolve(current)) };

      await expect(placeNewSession(store, 'fresh', sectionId, vi.fn())).resolves.toEqual({ failed: false });

      expect(store.move).not.toHaveBeenCalled();
    });

    it('reports a failed write and marks the placement failed, so the create still succeeds', async () => {
      const failure = new Error('disk full');
      const store = { move: vi.fn(() => Promise.reject(failure)) };
      const onError = vi.fn();

      await expect(placeNewSession(store, 'fresh', 's1', onError)).resolves.toEqual({ failed: true });

      expect(onError).toHaveBeenCalledWith(failure);
    });
  });
});

describe('spawnLocationIpc', () => {
  async function setup() {
    const file = join(await mkdtemp(join(tmpdir(), 'b4m-spawn-location-ipc-')), 'spawn-location.json');
    const broadcast = vi.fn();
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    registerSpawnLocationIpc(
      {
        handle: (channel: string, listener: (...args: never[]) => unknown) =>
          void handlers.set(channel, listener as never),
      },
      { preference: new SpawnLocationPreference(file), broadcast }
    );
    const call = (channel: string, ...args: unknown[]) => handlers.get(channel)?.({ sender: {} }, ...args);
    return { file, broadcast, call };
  }

  describe('registerSpawnLocationIpc', () => {
    it('answers the default before anything is saved', async () => {
      const { call } = await setup();
      expect(await call(IPC_CHANNELS.chatGetSpawnLocation)).toBe('worktree');
    });

    it('saves a location and tells every window', async () => {
      const { file, broadcast, call } = await setup();
      expect(await call(IPC_CHANNELS.chatSetSpawnLocation, 'local')).toBe('local');
      expect(broadcast).toHaveBeenCalledWith('local');
      expect(await call(IPC_CHANNELS.chatGetSpawnLocation)).toBe('local');
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ location: 'local' });
    });

    it.each([null, 'here', 42, { location: 'ask' }])(
      'reads garbage from the renderer as the default: %j',
      async input => {
        const { broadcast, call } = await setup();
        expect(await call(IPC_CHANNELS.chatSetSpawnLocation, input)).toBe('worktree');
        expect(broadcast).toHaveBeenCalledWith('worktree');
      }
    );
  });
});
