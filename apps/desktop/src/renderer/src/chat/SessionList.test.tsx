// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import type { ChatSessionMode, ChatSessionStatus, ChatSessionSummary, OrchestratorLabel } from '@shared/chat';
import type { WorkerTask } from '@shared/orchestration';
import { EMPTY_SIDEBAR_SECTIONS } from '@shared/sidebarSections';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopTheme } from '../theme';
import { setImportedInline } from './importedInline';
import { foldedParents, setNestingEnabled, toggleFolded } from './nestedSessions';
import { SessionList } from './SessionList';
import { useSessions } from './useChat';
import { chatBackedHostBridge } from '../__fixtures__/chatBackedHostBridge';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Rows drawn so far, one badge per row render; see the render-count test. */
const badgeRenders = vi.hoisted(() => ({ count: 0 }));
vi.mock('./SessionBadge', () => ({
  SessionBadge: () => {
    badgeRenders.count++;
    return null;
  },
}));

window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

window.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const summary = (id: string, title: string, extra: Partial<ChatSessionSummary> = {}) =>
  ({
    id,
    title,
    mode: 'chat',
    messageCount: 1,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    ...extra,
  }) as ChatSessionSummary;

let root: Root | null = null;
let host: HTMLElement | null = null;
let onSelect = vi.fn<(id: string) => void>();
let statuses = new Map<string, ChatSessionStatus>();
let renameSession = vi.fn<(id: string, title: string) => Promise<ChatSessionSummary | null>>();
/** The sessions owner's live summary listener, so a test can push what main would. */
let pushSummary: ((summary: ChatSessionSummary) => void) | null = null;
let setSessionOrchestratorLabel = vi.fn<(id: string, label: OrchestratorLabel) => Promise<ChatSessionSummary | null>>();

/** The real sessions owner under the list, so a rename travels the same path it does in the app. */
function Harness({ activeId, mode }: { activeId: string | null; mode: ChatSessionMode }) {
  const {
    sessions,
    loading,
    rename,
    renameError,
    clearRenameError,
    remove,
    togglePin,
    toggleArchived,
    setOrchestratorLabel,
  } = useSessions();
  return (
    <SessionList
      sessions={sessions}
      mode={mode}
      loading={loading}
      activeId={activeId}
      statuses={statuses}
      prSummaries={new Map()}
      collapsed={false}
      onToggleCollapsed={() => {}}
      onSelect={onSelect}
      onCreate={() => {}}
      onCreateInProject={() => {}}
      onCreateInSection={() => {}}
      onDelete={id => void remove(id)}
      onTogglePin={session => void togglePin(session)}
      onToggleArchived={session => void toggleArchived(session)}
      onSetOrchestratorLabel={(session, label) => void setOrchestratorLabel(session, label)}
      onRename={(session, title) => void rename(session, title)}
      onExport={() => {}}
      renameError={renameError}
      onDismissRenameError={clearRenameError}
      userSections={EMPTY_SIDEBAR_SECTIONS}
      sectionActions={{
        create: () => {},
        rename: () => {},
        remove: () => {},
        move: () => {},
        moveMany: async () => [],
        createWith: async () => [],
      }}
    />
  );
}

async function mount(
  sessions: ChatSessionSummary[],
  mode: ChatSessionMode = 'chat',
  extra: Record<string, unknown> = {},
  activeId: string | null = null
) {
  (window as unknown as { b4m: unknown }).b4m = {
    host: chatBackedHostBridge(),
    chat: {
      listSessions: async () => sessions,
      onSessionSummary: (listener: (summary: ChatSessionSummary) => void) => {
        pushSummary = listener;
        return () => undefined;
      },
      onStreamEvent: () => () => undefined,
      renameSession,
      setSessionOrchestratorLabel,
    },
    ...extra,
  };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <CssVarsProvider theme={desktopTheme}>
        <Harness activeId={activeId} mode={mode} />
      </CssVarsProvider>
    );
  });
}

const all = (testId: string) => Array.from(document.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`));
const el = (testId: string) => {
  const found = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  if (!found) throw new Error(`no ${testId}`);
  return found;
};
const query = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const titles = () => all('chat-session-title-text').map(node => node.textContent);
const renameInput = () => el('chat-session-rename-input') as HTMLInputElement;

const rowOf = (title: string) => {
  const row = all('chat-session-item').find(
    item => item.querySelector('[data-testid="chat-session-title-text"]')?.textContent === title
  );
  if (!row) throw new Error(`no row ${title}`);
  return row;
};

const doubleClickTitle = (title: string) =>
  act(() => {
    const text = rowOf(title).querySelector('[data-testid="chat-session-title-text"]');
    text?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  });

/** Opens the row's menu and picks Rename. The menu is a portal, so it lands on `document`. */
const renameFromMenu = (title: string) => {
  const item = rowOf(title).closest('li');
  act(() => item?.querySelector<HTMLElement>('[data-testid="chat-session-menu-btn"]')?.click());
  act(() => el('chat-rename-session-btn').click());
};

function typeOver(text: string) {
  const input = renameInput();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const press = (key: string, init: KeyboardEventInit = {}) =>
  act(() => {
    renameInput().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
  });

const settle = () => act(async () => undefined);

beforeEach(() => {
  badgeRenders.count = 0;
  onSelect = vi.fn();
  statuses = new Map();
  renameSession = vi.fn(async (id: string, title: string) => summary(id, title));
  setSessionOrchestratorLabel = vi.fn(async () => null);
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

describe('renaming a session from the sidebar', () => {
  it('turns the title into a focused input with the whole title selected from the menu', async () => {
    await mount([summary('a', 'Alpha'), summary('b', 'Beta')]);
    renameFromMenu('Beta');

    const input = renameInput();
    expect(input.value).toBe('Beta');
    expect(input.getAttribute('aria-label')).toBe('Rename session');
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 4]);
    expect(input.maxLength).toBe(60);
  });

  it('leaves the row menu shut once a rename from it is finished', async () => {
    await mount([summary('a', 'Alpha')]);
    renameFromMenu('Alpha');
    press('Escape');
    await settle();

    expect(query('chat-rename-session-btn')).toBeNull();
    expect(query('chat-session-menu-btn')?.getAttribute('aria-expanded')).not.toBe('true');
  });

  it('saves on Enter with the id and the trimmed title, and shows it at once', async () => {
    await mount([summary('a', 'Alpha'), summary('b', 'Beta')]);
    let resolve: (value: ChatSessionSummary | null) => void = () => {};
    renameSession.mockImplementation(() => new Promise(done => (resolve = done)));

    renameFromMenu('Beta');
    typeOver('   Gamma   ray  ');
    press('Enter');

    expect(renameSession).toHaveBeenCalledWith('b', 'Gamma ray');
    expect(query('chat-session-rename-input')).toBeNull();
    // Optimistic: the title is in the list before main has answered.
    expect(titles()).toContain('Gamma ray');

    await act(async () => resolve(summary('b', 'Gamma ray', { updatedAt: '2026-10-02T00:00:00.000Z' })));
    expect(titles()).toEqual(['Gamma ray', 'Alpha']);
  });

  it('saves on blur', async () => {
    await mount([summary('a', 'Alpha')]);
    doubleClickTitle('Alpha');
    typeOver('Omega');
    act(() => renameInput().blur());
    await settle();

    expect(renameSession).toHaveBeenCalledTimes(1);
    expect(renameSession).toHaveBeenCalledWith('a', 'Omega');
  });

  it('cancels on Escape, keeping the old title', async () => {
    await mount([summary('a', 'Alpha')]);
    doubleClickTitle('Alpha');
    typeOver('Omega');
    press('Escape');
    await settle();

    expect(renameSession).not.toHaveBeenCalled();
    expect(query('chat-session-rename-input')).toBeNull();
    expect(titles()).toEqual(['Alpha']);
  });

  // An empty title trims to the same value as a whitespace-only one.
  it.each([
    ['whitespace-only', '    '],
    ['unchanged', '  Alpha '],
  ])('treats an %s title as a no-op', async (_label, text) => {
    await mount([summary('a', 'Alpha')]);
    doubleClickTitle('Alpha');
    typeOver(text);
    press('Enter');
    await settle();

    expect(renameSession).not.toHaveBeenCalled();
    expect(titles()).toEqual(['Alpha']);
  });

  it.each([
    ['returns null', async () => null],
    [
      'throws',
      async () => {
        throw new Error('disk full');
      },
    ],
  ])('reverts the title and says so when main %s', async (_label, failure) => {
    await mount([summary('a', 'Alpha')]);
    renameSession.mockImplementation(failure);

    doubleClickTitle('Alpha');
    typeOver('Omega');
    press('Enter');
    await settle();

    expect(titles()).toEqual(['Alpha']);
    expect(el('chat-rename-error').textContent).toContain('Alpha');
    act(() => el('chat-rename-error').click());
    expect(query('chat-rename-error')).toBeNull();
  });

  it('does not open the session while editing, nor fire the session shortcuts', async () => {
    await mount([summary('a', 'Alpha'), summary('b', 'Beta')]);
    doubleClickTitle('Beta');
    onSelect.mockClear();

    act(() => renameInput().click());
    act(() => renameInput().closest<HTMLElement>('[data-testid="chat-session-item"]')?.click());
    press('1', { code: 'Digit1', altKey: true });
    press(' ');

    expect(onSelect).not.toHaveBeenCalled();
    expect(query('chat-session-rename-input')).not.toBeNull();
  });

  it('filters search against the new title straight away', async () => {
    await mount([summary('a', 'Alpha'), summary('b', 'Beta')]);
    renameSession.mockImplementation(() => new Promise(() => {}));
    const search = el('chat-search-input') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    act(() => {
      setter?.call(search, 'zeta');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(titles()).toEqual([]);

    act(() => {
      setter?.call(search, '');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    doubleClickTitle('Beta');
    typeOver('Zeta');
    press('Enter');
    act(() => {
      setter?.call(search, 'zeta');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(titles()).toEqual(['Zeta']);
  });

  it('renames pinned, archived and project-grouped sessions too', async () => {
    const project = { directory: '/work/widgets', name: 'widgets' } as ChatSessionSummary['project'];
    await mount(
      [
        summary('p', 'Pinned one', { mode: 'code', pinned: true }),
        summary('g', 'Grouped one', { mode: 'code', project }),
        summary('x', 'Archived one', { mode: 'code', archived: true }),
      ],
      'code'
    );
    act(() => el('sidebar-archived-btn').click());
    expect(all('project-group')).toHaveLength(1);

    for (const [id, title] of [
      ['p', 'Pinned one'],
      ['g', 'Grouped one'],
      ['x', 'Archived one'],
    ]) {
      renameFromMenu(title);
      typeOver(`${title} renamed`);
      press('Enter');
      await settle();
      expect(renameSession).toHaveBeenLastCalledWith(id, `${title} renamed`);
    }
  });

  it('redraws only the edited row among a hundred', async () => {
    const many = Array.from({ length: 100 }, (_, index) => summary(`s${index}`, `Session ${index}`));
    await mount(many);

    badgeRenders.count = 0;
    doubleClickTitle('Session 42');
    expect(badgeRenders.count).toBe(1);

    badgeRenders.count = 0;
    typeOver('Renamed');
    press('Enter');
    await settle();
    // The edited row redraws for the optimistic title and again when it is applied; no other row does.
    expect(badgeRenders.count).toBeLessThanOrEqual(3);
  });
});

describe('sessions imported from Claude', () => {
  const origin = { kind: 'claude-code' as const, sourceId: 's', importedAt: 'x', sourceUpdatedAt: 'x' };

  it('join their project group by default', async () => {
    const project = { directory: '/work/widgets', name: 'widgets' } as ChatSessionSummary['project'];
    await mount(
      [
        summary('own', 'My own work', { mode: 'code', project }),
        summary('cc-1', 'Imported work', { mode: 'code', project, importOrigin: origin }),
      ],
      'code'
    );
    expect(query('sidebar-imported')).toBeNull();
    expect(all('project-group')).toHaveLength(1);
    expect(titles()).toEqual(['My own work', 'Imported work']);
    expect(all('session-imported-badge')).toHaveLength(1);
  });
});

describe('sessions imported from Claude, in their own section', () => {
  const origin = { kind: 'claude-code' as const, sourceId: 's', importedAt: 'x', sourceUpdatedAt: 'x' };
  beforeEach(() => setImportedInline(false));
  afterEach(() => setImportedInline(true));
  const typeSearch = (text: string) => {
    const search = el('chat-search-input') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    act(() => {
      setter?.call(search, text);
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  it('sit in a collapsed section with a badge, and a search reaches them', async () => {
    await mount([
      summary('own', 'My own chat'),
      summary('cc-1', 'Imported work', { importOrigin: origin }),
      summary('cc-2', 'Continued import', { importOrigin: { ...origin, forkedAt: 'x' } }),
    ]);
    expect(titles()).toEqual(['My own chat', 'Continued import']);
    expect(el('sidebar-imported-toggle-btn').textContent).toContain('Imported from Claude (1)');

    act(() => el('sidebar-imported-toggle-btn').click());
    expect(titles()).toEqual(['My own chat', 'Continued import', 'Imported work']);
    const badges = all('session-imported-badge');
    expect(badges.map(badge => badge.dataset.importForked)).toEqual(['true', 'false']);

    act(() => el('sidebar-imported-toggle-btn').click());
    typeSearch('imported work');
    expect(titles()).toEqual(['Imported work']);
  });

  it('lets the session shortcuts reach imported rows a search has put on screen', async () => {
    await mount([summary('own', 'My own chat'), summary('cc-1', 'Imported work', { importOrigin: origin })]);
    typeSearch('imported');
    onSelect.mockClear();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', altKey: true, bubbles: true }));
    });
    expect(onSelect).toHaveBeenCalledWith('cc-1');
  });

  it('re-lists once when main says imported sessions changed', async () => {
    let listener: (() => void) | null = null;
    let sessions = [summary('own', 'Mine')];
    await mount([], 'chat', {
      claudeImport: {
        onSessionsChanged: (next: () => void) => {
          listener = next;
          return () => undefined;
        },
      },
    });
    (
      window as unknown as { b4m: { chat: { listSessions: () => Promise<ChatSessionSummary[]> } } }
    ).b4m.chat.listSessions = async () => sessions;
    sessions = [summary('own', 'Mine'), summary('cc-1', 'New import', { importOrigin: origin })];
    await act(async () => listener?.());
    await settle();
    expect(el('sidebar-imported-toggle-btn').textContent).toContain('(1)');
  });
});

describe('sub-sessions an agent spawned', () => {
  const spawned = (id: string, title: string, parentSessionId: string) =>
    summary(id, title, { origin: { parentSessionId, depth: 1, seedPrompt: 'go' } });
  const sessions = () => [
    summary('root', 'Root'),
    spawned('kid-a', 'Kid A', 'root'),
    spawned('kid-b', 'Kid B', 'root'),
    spawned('grandkid', 'Grandkid', 'kid-a'),
  ];
  const depthOf = (title: string) => rowOf(title).closest('li')?.getAttribute('data-nest-depth') ?? null;
  const foldButton = () => el('chat-session-fold-btn');

  afterEach(() => {
    for (const id of [...foldedParents()]) toggleFolded(id);
    setNestingEnabled(true);
  });

  const hintOf = (title: string) =>
    rowOf(title).closest('li')?.querySelector('[data-testid="chat-session-parent-hint"]')?.textContent ?? null;

  it('draw indented under their parent, which counts them on its fold pill', async () => {
    await mount(sessions());
    expect(titles()).toEqual(['Root', 'Kid A', 'Grandkid', 'Kid B']);
    expect([depthOf('Root'), depthOf('Kid A'), depthOf('Grandkid'), depthOf('Kid B')]).toEqual([null, '1', '2', '1']);
    expect(all('chat-session-fold-btn').map(pill => pill.textContent)).toEqual(['3', '1']);
    expect([hintOf('Kid A'), hintOf('Kid B'), hintOf('Grandkid')]).toEqual([null, null, null]);
  });

  const glyphOn = (title: string) =>
    rowOf(title).closest('li')?.querySelector('[data-testid="chat-session-orchestrator-glyph"]') ?? null;
  const sideChat = (id: string, title: string, parentSessionId: string) =>
    summary(id, title, { origin: { parentSessionId, depth: 1, seedPrompt: 'go', kind: 'side-chat' } });
  const openMenuOf = (title: string) =>
    act(() => rowOf(title).closest('li')?.querySelector<HTMLElement>('[data-testid="chat-session-menu-btn"]')?.click());

  it('marks a session whose agent started sub-sessions, however it was started, with the orchestrator glyph', async () => {
    await mount([
      ...sessions(),
      summary('fresh', 'Fresh orchestrator', { orchestrate: true }),
      summary('relaunched', 'Relaunched orchestrator', { orchestrator: true }),
      summary('lapsed', 'Lapsed orchestrator'),
      summary('worker', 'Worker', {
        origin: { parentSessionId: 'lapsed', depth: 1, seedPrompt: 'go' },
        workerTask: {} as WorkerTask,
      }),
    ]);
    expect(glyphOn('Fresh orchestrator')?.getAttribute('aria-label')).toBe('Orchestrator');
    expect(glyphOn('Relaunched orchestrator')).not.toBeNull();
    expect(glyphOn('Lapsed orchestrator')).not.toBeNull();
    expect(glyphOn('Root')).not.toBeNull();
    expect(glyphOn('Kid A')).not.toBeNull();
    expect([glyphOn('Kid B'), glyphOn('Grandkid'), glyphOn('Worker')]).toEqual([null, null, null]);
  });

  it('leaves a parent of side chats only unmarked', async () => {
    await mount([summary('root', 'Root'), sideChat('side', 'Side chat', 'root')]);
    expect(glyphOn('Root')).toBeNull();
  });

  it("lets the user's override win in both directions", async () => {
    await mount([
      ...sessions(),
      summary('hidden', 'Hidden orchestrator', { orchestrate: true, orchestratorLabel: 'off' }),
      summary('shown', 'Shown plain', { orchestratorLabel: 'on' }),
      summary('quiet', 'Quiet root', { orchestratorLabel: 'off' }),
      spawned('quiet-kid', 'Quiet kid', 'quiet'),
    ]);
    expect(glyphOn('Hidden orchestrator')).toBeNull();
    expect(glyphOn('Quiet root')).toBeNull();
    expect(glyphOn('Shown plain')).not.toBeNull();
    expect(glyphOn('Root')).not.toBeNull();
  });

  it('turns the label off from the row menu, and hands it back to the automatic rule when turned on again', async () => {
    setSessionOrchestratorLabel = vi.fn(async (id: string, label: OrchestratorLabel) =>
      summary(id, 'Root', label === 'auto' ? {} : { orchestratorLabel: label })
    );
    await mount(sessions());

    openMenuOf('Root');
    expect(el('chat-session-orchestrator-label-btn').textContent).toContain("Don't show as orchestrator");
    act(() => el('chat-session-orchestrator-label-btn').click());
    await settle();
    expect(setSessionOrchestratorLabel).toHaveBeenLastCalledWith('root', 'off');
    expect(glyphOn('Root')).toBeNull();

    openMenuOf('Root');
    expect(el('chat-session-orchestrator-label-btn').textContent).toContain('Show as orchestrator');
    act(() => el('chat-session-orchestrator-label-btn').click());
    await settle();
    expect(setSessionOrchestratorLabel).toHaveBeenLastCalledWith('root', 'auto');
    expect(glyphOn('Root')).not.toBeNull();
  });

  it('redraws the glyph when main pushes a label the agent set', async () => {
    await mount([summary('plain', 'Plain')]);
    expect(glyphOn('Plain')).toBeNull();
    act(() => pushSummary?.(summary('plain', 'Plain', { orchestratorLabel: 'on' })));
    await settle();
    expect(glyphOn('Plain')).not.toBeNull();
  });

  it('pins the label on for a session the automatic rule leaves unmarked', async () => {
    await mount([summary('plain', 'Plain')]);
    openMenuOf('Plain');
    act(() => el('chat-session-orchestrator-label-btn').click());
    await settle();
    expect(setSessionOrchestratorLabel).toHaveBeenLastCalledWith('plain', 'on');
  });

  it('caps the indent at three levels and labels deeper sessions', async () => {
    const chain = [summary('s0', 'Level 1')];
    for (let level = 1; level <= 4; level += 1) chain.push(spawned(`s${level}`, `Level ${level + 1}`, `s${level - 1}`));
    await mount(chain);
    expect(chain.map(entry => depthOf(entry.title))).toEqual([null, '1', '2', '3', '3']);
    expect(rowOf('Level 4').closest('li')?.querySelector('[data-testid="chat-session-depth-chip"]')).toBeNull();
    expect(rowOf('Level 5').closest('li')?.querySelector('[data-testid="chat-session-depth-chip"]')?.textContent).toBe(
      'level 5'
    );
  });

  it('keeps the level-3 rail running past a deeper row', async () => {
    await mount([
      summary('s0', 'Top'),
      spawned('s1', 'L1', 's0'),
      spawned('s2', 'L2', 's1'),
      spawned('a', 'A', 's2'),
      spawned('b', 'B', 's2'),
      spawned('d', 'D', 'a'),
    ]);
    expect(depthOf('D')).toBe('3');
    const guides = rowOf('D').closest('li')?.getAttribute('data-nest-guides') ?? '';
    expect(guides).toHaveLength(3);
    expect(guides.endsWith('1')).toBe(true);
  });

  it('lights the elbows on the path to a waiting or working descendant', async () => {
    statuses = new Map([
      ['grandkid', 'needs-action'],
      ['kid-b', 'processing'],
    ]);
    await mount(sessions());
    const heat = (title: string) => rowOf(title).closest('li')?.getAttribute('data-nest-heat') ?? null;
    expect([heat('Root'), heat('Kid A'), heat('Grandkid'), heat('Kid B')]).toEqual([
      null,
      'needs-action',
      'needs-action',
      'processing',
    ]);
  });

  it('fold away and come back from the pill, without opening the parent', async () => {
    await mount(sessions());
    act(() => foldButton().click());
    expect(titles()).toEqual(['Root']);
    expect(foldButton().getAttribute('data-folded')).toBe('true');
    expect(onSelect).not.toHaveBeenCalled();

    act(() => foldButton().click());
    expect(titles()).toEqual(['Root', 'Kid A', 'Grandkid', 'Kid B']);
  });

  it('fold and unfold from the keyboard on the parent row', async () => {
    await mount(sessions());
    const key = (key: string) =>
      act(() => {
        rowOf('Root').dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      });
    key('ArrowLeft');
    expect(titles()).toEqual(['Root']);
    key('ArrowRight');
    expect(titles()).toEqual(['Root', 'Kid A', 'Grandkid', 'Kid B']);
  });

  it('open up under a search so a matching child is never hidden', async () => {
    toggleFolded('root');
    await mount(sessions());
    expect(titles()).toEqual(['Root']);
    const input = el('chat-search-input') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    act(() => {
      setter?.call(input, 'Kid');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    // A search is a flat list: no tree, and each result says where it came from.
    expect(titles()).toEqual(['Kid A', 'Kid B', 'Grandkid']);
    expect([depthOf('Kid A'), depthOf('Grandkid')]).toEqual([null, null]);
    expect([hintOf('Kid A'), hintOf('Grandkid')]).toEqual(['from Root', 'from Kid A']);
  });

  it('leave the pill inert under a search, where a fold could not show', async () => {
    await mount(sessions());
    const input = el('chat-search-input') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    act(() => {
      setter?.call(input, 'Kid');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(query('chat-session-fold-btn')).toBeNull();
    expect(foldedParents().has('kid-a')).toBe(false);
    expect(titles()).toEqual(['Kid A', 'Kid B', 'Grandkid']);
  });

  it('unfold the branches holding the open session, and still fold on request', async () => {
    toggleFolded('root');
    await mount(sessions(), 'chat', {}, 'grandkid');
    expect(titles()).toEqual(['Root', 'Kid A', 'Grandkid', 'Kid B']);
    expect(foldedParents().has('root')).toBe(false);

    act(() => all('chat-session-fold-btn')[0].click());
    expect(titles()).toEqual(['Root']);
  });

  it('list flat when the setting is off', async () => {
    setNestingEnabled(false);
    await mount(sessions());
    expect(titles()).toEqual(['Root', 'Kid A', 'Kid B', 'Grandkid']);
    expect(hintOf('Kid A')).toBeNull();
    expect(query('chat-session-fold-btn')).toBeNull();
  });
});

describe('messaging a session from the sidebar', () => {
  const openMenu = (title: string) =>
    act(() => rowOf(title).closest('li')?.querySelector<HTMLElement>('[data-testid="chat-session-menu-btn"]')?.click());

  it('opens a dialog and sends to that row without selecting it', async () => {
    const sendMessage = vi.fn(async () => ({ ok: true as const, messageId: 'm1' }));
    await mount([summary('a', 'Alpha'), summary('b', 'Beta')], 'chat', {}, 'a');
    (window as unknown as { b4m: { chat: Record<string, unknown> } }).b4m.chat.sendMessage = sendMessage;

    openMenu('Beta');
    act(() => el('session-row-message-action').click());
    const input = el('message-session-dialog').querySelector('textarea') as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    act(() => {
      setter?.call(input, 'hello');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => el('message-session-send-btn').click());

    expect(sendMessage).toHaveBeenCalledWith({ sessionId: 'b', text: 'hello', typedText: 'hello' });
    expect(onSelect).not.toHaveBeenCalled();
    expect(query('message-session-dialog')).toBeNull();
  });
});

describe('finding a session by issue or PR number', () => {
  const typeSearch = (text: string) => {
    const input = el('chat-search-input') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    act(() => {
      setter?.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    return input;
  };
  const refSessions = () => [
    summary('plain', 'Mentions 1234 in passing', { updatedAt: '2026-10-05T00:00:00.000Z' }),
    summary('linked', '#1234 | PR#5678 | sidebar search'),
    summary('mentioned', 'Reading around', { githubRefs: [{ kind: 'pr', number: 1234, repo: 'acme/widgets' }] }),
  ];

  it('lists ref matches first with a chip, then title matches', async () => {
    await mount(refSessions());
    typeSearch('1234');
    const refRows = el('sidebar-ref-matches');
    const refTitles = Array.from(refRows.querySelectorAll('[data-testid="chat-session-title-text"]')).map(
      node => node.textContent
    );
    expect(refTitles).toEqual(['#1234 | PR#5678 | sidebar search', 'Reading around']);
    expect(
      Array.from(refRows.querySelectorAll('[data-testid="chat-session-ref-chip"]')).map(n => n.textContent)
    ).toEqual(['Issue #1234', 'PR widgets#1234']);
    expect(titles()).toEqual(['#1234 | PR#5678 | sidebar search', 'Reading around', 'Mentions 1234 in passing']);
  });

  it('opens the top hit on Enter, and clears the search on Escape', async () => {
    await mount(refSessions());
    typeSearch('PR#5678');
    act(() => {
      el('chat-search-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onSelect).toHaveBeenCalledWith('linked');

    const input = typeSearch('1234');
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(input.value).toBe('');
    expect(query('sidebar-ref-matches')).toBeNull();
  });

  it('focuses the search on the modifier plus Shift+F, unless another view already took the chord, and on modifier plus K', async () => {
    await mount(refSessions());
    const chord = () =>
      new KeyboardEvent('keydown', {
        key: 'F',
        code: 'KeyF',
        metaKey: true,
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
    const taken = (event: KeyboardEvent) => event.preventDefault();
    window.addEventListener('keydown', taken, true);
    act(() => {
      window.dispatchEvent(chord());
    });
    window.removeEventListener('keydown', taken, true);
    expect(document.activeElement).not.toBe(el('chat-search-input'));

    act(() => {
      window.dispatchEvent(chord());
    });
    expect(document.activeElement).toBe(el('chat-search-input'));

    act(() => el('chat-search-input').blur());
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true }));
    });
    expect(document.activeElement).toBe(el('chat-search-input'));
  });
});
