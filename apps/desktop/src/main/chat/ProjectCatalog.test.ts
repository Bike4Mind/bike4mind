import { describe, expect, it, vi } from 'vitest';
import type { ChatSession } from '@shared/chat';
import { IPC_CHANNELS } from '@shared/ipc';
import type { WebProjectsState } from '@shared/webProjects';
import { DESKTOP_PROJECT_DESCRIPTION, ProjectCatalog, type ProjectApi } from './ProjectCatalog';
import { registerWebProjectsIpc } from './webProjectsIpc';

const resource = (id: string, name: string, sessionIds: string[]) => ({
  id,
  name,
  description: '',
  session_ids: sessionIds,
  file_ids: [],
  created_at: null,
  updated_at: null,
});

function setup(api: Partial<ProjectApi> = {}) {
  let scope: string | null = 'account-1';
  const published: WebProjectsState[] = [];
  const client: ProjectApi = {
    get: vi.fn(async () => ({ data: [resource('p1', 'Launch', ['nb1'])], next_cursor: null })),
    post: vi.fn(async () => resource('p1', 'Launch', ['nb1', 'nb2'])),
    delete: vi.fn(async () => undefined),
    ...api,
  };
  const catalog = new ProjectCatalog({
    api: () => (scope ? client : null),
    scopeKey: () => scope,
    publish: state => published.push(state),
    logger: { warn: () => {} },
  });
  return { catalog, client, published, setScope: (next: string | null) => (scope = next) };
}

describe('ProjectCatalog', () => {
  it('lists every page and answers which project a notebook is in', async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce({ data: [resource('p1', 'Launch', ['nb1'])], next_cursor: 'c2' })
      .mockResolvedValueOnce({ data: [resource('p2', 'Research', ['nb2'])], next_cursor: null });
    const { catalog, published } = setup({ get });
    await catalog.refresh();
    expect(get).toHaveBeenLastCalledWith('/api/v1/projects', { params: { limit: 100, cursor: 'c2' } });
    expect(published.map(state => state.status)).toEqual(['loading', 'ready']);
    expect(catalog.projectIdForNotebook('nb2')).toBe('p2');
    expect(catalog.projectIdForNotebook('nb-elsewhere')).toBeUndefined();
  });

  it('reports a failed first list, and keeps a shown list when a later refresh fails', async () => {
    const get = vi.fn().mockRejectedValueOnce(new Error('down'));
    const { catalog } = setup({ get });
    await catalog.refresh();
    expect(catalog.getState().status).toBe('error');
    get.mockResolvedValueOnce({ data: [resource('p1', 'Launch', [])], next_cursor: null });
    await catalog.refresh();
    get.mockRejectedValueOnce(new Error('down again'));
    await catalog.refresh();
    expect(catalog.getState().status).toBe('ready');
  });

  it('drops the list on an account change, and discards a list that lands after one', async () => {
    let release: (value: unknown) => void = () => {};
    const get = vi.fn(() => new Promise(resolve => (release = resolve)));
    const { catalog, setScope } = setup({ get });
    const pending = catalog.refresh();
    setScope('account-2');
    catalog.syncScope();
    release({ data: [resource('p1', 'Launch', ['nb1'])], next_cursor: null });
    await pending;
    expect(catalog.getState().status).toBe('off');
    expect(catalog.projectIdForNotebook('nb1')).toBeUndefined();
  });

  it('re-reads a list that was in flight when the server acknowledged a membership change', async () => {
    const { catalog, client } = setup();
    await catalog.refresh();
    const releases: Array<(value: unknown) => void> = [];
    vi.mocked(client.get).mockImplementation(() => new Promise(resolve => releases.push(resolve)));
    const added = catalog.refresh();
    await catalog.add('p1', 'nb2');
    releases.shift()?.({ data: [resource('p1', 'Launch', ['nb1'])], next_cursor: null });
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    expect(catalog.projectIdForNotebook('nb2')).toBe('p1');
    releases.shift()?.({ data: [resource('p1', 'Launch', ['nb1', 'nb2'])], next_cursor: null });
    await added;
    expect(catalog.projectIdForNotebook('nb2')).toBe('p1');

    const removed = catalog.refresh();
    await catalog.remove('p1', 'nb2');
    releases.shift()?.({ data: [resource('p1', 'Launch', ['nb1', 'nb2'])], next_cursor: null });
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    expect(catalog.projectIdForNotebook('nb2')).toBeUndefined();
    releases.shift()?.({ data: [resource('p1', 'Launch', ['nb1'])], next_cursor: null });
    await removed;
    expect(catalog.projectIdForNotebook('nb2')).toBeUndefined();
  });

  it('adds, removes and creates through the public routes, updating membership', async () => {
    const { catalog, client } = setup();
    await catalog.refresh();
    await catalog.add('p1', 'nb2');
    expect(client.post).toHaveBeenCalledWith('/api/v1/projects/p1/sessions', { session_ids: ['nb2'] });
    expect(catalog.projectIdForNotebook('nb2')).toBe('p1');
    await catalog.remove('p1', 'nb2');
    expect(client.delete).toHaveBeenCalledWith('/api/v1/projects/p1/sessions/nb2');
    expect(catalog.projectIdForNotebook('nb2')).toBeUndefined();
    vi.mocked(client.post).mockResolvedValueOnce(resource('p9', 'Spring', ['nb3']));
    expect((await catalog.create('Spring', 'nb3')).id).toBe('p9');
    expect(client.post).toHaveBeenLastCalledWith('/api/v1/projects', {
      name: 'Spring',
      description: DESKTOP_PROJECT_DESCRIPTION,
      session_ids: ['nb3'],
    });
    expect(catalog.projectIdForNotebook('nb3')).toBe('p9');
  });
});

describe('registerWebProjectsIpc: only web chats join a project', () => {
  const linked = (id: string, notebookId: string): ChatSession =>
    ({
      id,
      mode: 'chat',
      model: 'm',
      messages: [],
      importOrigin: { kind: 'b4m-web', sourceId: notebookId, importedAt: 'x', sourceUpdatedAt: 'x' },
    }) as unknown as ChatSession;
  const sessions: Record<string, ChatSession> = {
    web: linked('web', 'nb-web'),
    local: { id: 'local', mode: 'chat', model: 'm', messages: [] } as unknown as ChatSession,
    copy: {
      ...linked('copy', 'nb-web'),
      messages: [{ id: 'local-message', role: 'user', content: 'hi', createdAt: 'x' }],
    } as unknown as ChatSession,
  };

  function handlers() {
    const registered = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const catalog = {
      getState: vi.fn(),
      refresh: vi.fn(),
      create: vi.fn(async () => ({ id: 'p-new', name: 'n', sessionIds: [] })),
      add: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
    };
    registerWebProjectsIpc(
      {
        handle: (channel: string, run: (event: unknown, ...args: unknown[]) => unknown) => registered.set(channel, run),
      } as never,
      {
        catalog,
        getSession: async id => sessions[id] ?? null,
        openProjectOnWeb: vi.fn(async () => undefined),
        logger: { warn: () => {} },
      }
    );
    const call = (channel: string, payload: unknown) => registered.get(channel)?.({}, payload);
    return { call, catalog };
  }

  it('adds a web chat by its notebook id', async () => {
    const { call, catalog } = handlers();
    expect(await call(IPC_CHANNELS.webProjectsAdd, { projectId: 'p1', sessionId: 'web' })).toBe(true);
    expect(catalog.add).toHaveBeenCalledWith('p1', 'nb-web');
  });

  it('refuses a chat on this computer and a chat continued locally', async () => {
    const { call, catalog } = handlers();
    expect(await call(IPC_CHANNELS.webProjectsAdd, { projectId: 'p1', sessionId: 'local' })).toBe(false);
    expect(await call(IPC_CHANNELS.webProjectsAdd, { projectId: 'p1', sessionId: 'copy' })).toBe(false);
    expect(await call(IPC_CHANNELS.webProjectsCreate, { name: 'X', sessionId: 'local' })).toBeNull();
    expect(catalog.add).not.toHaveBeenCalled();
    expect(catalog.create).not.toHaveBeenCalled();
  });

  it('refuses a project id that is not a plain server id', async () => {
    const { call, catalog } = handlers();
    expect(await call(IPC_CHANNELS.webProjectsAdd, { projectId: '../admin', sessionId: 'web' })).toBe(false);
    expect(catalog.add).not.toHaveBeenCalled();
  });
});
