// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import type { ChatSessionSummary } from '@shared/chat';
import { EMPTY_SIDEBAR_SECTIONS } from '@shared/sidebarSections';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopTheme } from '../theme';
import { SessionList } from './SessionList';
import type { WebProject } from '@shared/webProjects';
import type { SidebarWebProjects } from './SessionList';
import { chatBackedHostBridge } from '../__fixtures__/chatBackedHostBridge';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('./SessionBadge', () => ({ SessionBadge: () => null }));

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

const summary = (id: string, title: string, extra: Partial<ChatSessionSummary> = {}): ChatSessionSummary =>
  ({
    id,
    title,
    mode: 'chat',
    messageCount: 1,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: `2026-10-0${9 - Number(id.replace(/\D/g, '') || 0)}T00:00:00.000Z`,
    ...extra,
  }) as ChatSessionSummary;

let host: HTMLDivElement | null = null;
let root: Root | null = null;
let onSelect = vi.fn<(id: string) => void>();
type ListProps = Parameters<typeof SessionList>[0];

async function mount(sessions: ChatSessionSummary[], activeId: string | null = null, extra: Partial<ListProps> = {}) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <CssVarsProvider theme={desktopTheme}>
        <SessionList
          sessions={sessions}
          mode="chat"
          loading={false}
          activeId={activeId}
          statuses={new Map()}
          prSummaries={new Map()}
          collapsed={false}
          onToggleCollapsed={() => {}}
          onSelect={onSelect}
          onCreate={() => {}}
          onCreateInProject={() => {}}
          onCreateInSection={() => {}}
          onDelete={() => {}}
          onDeleteMany={async () => []}
          onTogglePin={() => {}}
          onToggleArchived={() => {}}
          onSetOrchestratorLabel={() => {}}
          onRename={() => {}}
          onExport={() => {}}
          userSections={EMPTY_SIDEBAR_SECTIONS}
          sectionActions={{
            create: () => {},
            rename: () => {},
            remove: () => {},
            move: () => {},
            moveMany: async () => [],
            createWith: async () => [],
          }}
          {...extra}
        />
      </CssVarsProvider>
    );
  });
}

const query = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const queryAll = (testId: string) => Array.from(document.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`));
const settle = () => act(async () => undefined);
const row = (id: string) => {
  const found = document.querySelector<HTMLElement>(`[data-testid="chat-session-item"][data-session-id="${id}"]`);
  if (!found) throw new Error(`no row ${id}`);
  return found;
};
const drawnIds = () => queryAll('chat-session-item').map(node => node.dataset.sessionId);
const selectedIds = () =>
  Array.from(document.querySelectorAll<HTMLElement>('[data-multi-selected="true"]'), node => node.dataset.sessionId);
const click = async (node: HTMLElement | null, init: MouseEventInit = {}) => {
  if (!node) throw new Error('nothing to click');
  act(() => {
    node.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
  });
  await settle();
};
const openRowMenu = async (id: string) => {
  const button = row(id).closest('li')?.querySelector<HTMLElement>('[data-testid="chat-session-menu-btn"]') ?? null;
  await click(button);
};
const projectToggle = (projectId: string) =>
  document.querySelector<HTMLElement>(
    `[data-testid="sidebar-project"][data-project-id="${projectId}"] [data-testid="sidebar-project-toggle-btn"]`
  );

beforeEach(() => {
  Object.assign(window, {
    b4m: { host: chatBackedHostBridge(), chat: { inspectWorktreeRemoval: vi.fn(async () => null) } },
  });
  onSelect = vi.fn();
  window.localStorage.clear();
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const web = (id: string, notebookId: string, extra: Partial<ChatSessionSummary> = {}) =>
  summary(id, `Chat ${id}`, {
    importOrigin: { kind: 'b4m-web', sourceId: notebookId, importedAt: 'x', sourceUpdatedAt: 'x' },
    ...extra,
  });

const PROJECTS: WebProject[] = [
  { id: 'p1', name: 'Launch', sessionIds: ['nb1', 'nb2'] },
  { id: 'p2', name: 'Empty', sessionIds: [] },
];

function projectsProps(overrides: Partial<SidebarWebProjects> = {}): SidebarWebProjects {
  return {
    state: { status: 'ready', projects: PROJECTS },
    onRetry: vi.fn(),
    onCreate: vi.fn(async () => 'p-new'),
    onAdd: vi.fn(async () => true),
    onRemove: vi.fn(async () => true),
    onNewChat: vi.fn(),
    onOpenOnWeb: vi.fn(),
    ...overrides,
  };
}

// s1, s2 in project p1; s3 pinned; s4, s5 loose (dated).
const SESSIONS = [
  web('s1', 'nb1'),
  web('s2', 'nb2'),
  web('s3', 'nb3', { pinned: true }),
  web('s4', 'nb4'),
  summary('s5', 'Local chat'),
];

describe('SessionList Projects block', () => {
  it('draws Projects after Pinned and before the divided date groups, collapsed by default', async () => {
    await mount(SESSIONS, null, { webProjects: projectsProps() });
    const order = ['sidebar-pinned', 'sidebar-projects', 'sidebar-date-groups-divider'].map(id => query(id));
    expect(order.every(Boolean)).toBe(true);
    expect(order[0]!.compareDocumentPosition(order[1]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(order[1]!.compareDocumentPosition(order[2]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(projectToggle('p1')?.getAttribute('aria-expanded')).toBe('false');
    expect(drawnIds()).toEqual(['s3', 's4', 's5']);
  });

  it('expands a project with its chats, and shows "No chats yet" for an empty one', async () => {
    await mount(SESSIONS, null, { webProjects: projectsProps() });
    await click(projectToggle('p1'));
    await click(projectToggle('p2'));
    expect(drawnIds()).toEqual(['s3', 's1', 's2', 's4', 's5']);
    expect(queryAll('sidebar-projects-note').map(node => node.textContent)).toEqual(['No chats yet']);
  });

  it('opens the project that holds the open chat', async () => {
    await mount(SESSIONS, 's2', { webProjects: projectsProps() });
    expect(projectToggle('p1')?.getAttribute('aria-expanded')).toBe('true');
  });

  it('extends a Shift+click range across Pinned, a project and the date groups in drawn order', async () => {
    await mount(SESSIONS, null, { webProjects: projectsProps() });
    await click(projectToggle('p1'));
    await click(row('s3'), { metaKey: true, ctrlKey: true });
    await click(row('s4'), { shiftKey: true });
    expect(selectedIds()).toEqual(['s3', 's1', 's2', 's4']);
  });

  it('leaves a collapsed project out of a range', async () => {
    await mount(SESSIONS, null, { webProjects: projectsProps() });
    await click(row('s3'), { metaKey: true, ctrlKey: true });
    await click(row('s4'), { shiftKey: true });
    expect(selectedIds()).toEqual(['s3', 's4']);
  });

  it('draws nothing without sync, and nothing for an account with no projects', async () => {
    await mount(SESSIONS, null);
    expect(query('sidebar-projects')).toBeNull();
    act(() => root?.unmount());
    host?.remove();
    await mount(SESSIONS, null, { webProjects: projectsProps({ state: { status: 'ready', projects: [] } }) });
    expect(query('sidebar-projects')).toBeNull();
  });

  it('says loading, and offers Try again when the list failed', async () => {
    const onRetry = vi.fn();
    await mount(SESSIONS, null, { webProjects: projectsProps({ state: { status: 'loading' } }) });
    expect(query('sidebar-projects')?.textContent).toContain('Loading projects...');
    act(() => root?.unmount());
    host?.remove();
    await mount(SESSIONS, null, { webProjects: projectsProps({ state: { status: 'error' }, onRetry }) });
    expect(query('sidebar-projects')?.textContent).toContain('Could not load projects.');
    await click(query('sidebar-projects-retry-btn'));
    expect(onRetry).toHaveBeenCalled();
  });
});

describe('Add to project', () => {
  it('is disabled with its reason for a chat on this computer', async () => {
    await mount(SESSIONS, null, { webProjects: projectsProps() });
    await openRowMenu('s5');
    const item = query('chat-add-to-project-btn');
    expect(item?.getAttribute('aria-disabled')).toBe('true');
    expect(item?.textContent).toContain('Only web chats can join a project');
  });

  it('is left out while sync is off', async () => {
    await mount(SESSIONS, null);
    await openRowMenu('s4');
    expect(query('chat-add-to-project-btn')).toBeNull();
  });

  it('asks the share confirm, then adds and reveals the chat in its project', async () => {
    const webProjects = projectsProps();
    await mount(SESSIONS, null, { webProjects });
    await openRowMenu('s4');
    await click(query('chat-add-to-project-btn'));
    expect(query('chat-project-explainer')?.textContent).toBe(
      'Projects are shared on Bike4Mind web and give replies their files and instructions.'
    );
    await click(document.querySelector<HTMLElement>('[data-testid="chat-project-pick-btn"][data-project-id="p2"]'));
    expect(webProjects.onAdd).not.toHaveBeenCalled();
    expect(query('project-share-confirm-dialog')?.textContent).toContain('Add this chat to Empty?');
    await click(query('project-share-confirm-btn'));
    expect(webProjects.onAdd).toHaveBeenCalledWith('s4', 'p2');
    expect(query('project-share-confirm-dialog')).toBeNull();
    expect(projectToggle('p2')?.getAttribute('aria-expanded')).toBe('true');
  });

  it('does nothing on Cancel, and saves no "Don\'t ask again"', async () => {
    const webProjects = projectsProps();
    await mount(SESSIONS, null, { webProjects });
    await openRowMenu('s4');
    await click(query('chat-add-to-project-btn'));
    await click(document.querySelector<HTMLElement>('[data-testid="chat-project-pick-btn"][data-project-id="p1"]'));
    await click(query('project-share-dont-ask-checkbox'));
    await click(query('project-share-cancel-btn'));
    expect(webProjects.onAdd).not.toHaveBeenCalled();
    expect(window.localStorage.getItem('b4m.projects.dontAskShare')).toBeNull();
  });

  it('skips the confirm once "Don\'t ask again" was ticked and confirmed for that project', async () => {
    const webProjects = projectsProps();
    await mount(SESSIONS, null, { webProjects });
    await openRowMenu('s4');
    await click(query('chat-add-to-project-btn'));
    await click(document.querySelector<HTMLElement>('[data-testid="chat-project-pick-btn"][data-project-id="p2"]'));
    await click(query('project-share-dont-ask-checkbox'));
    await click(query('project-share-confirm-btn'));
    act(() => root?.unmount());
    host?.remove();
    await mount([...SESSIONS, web('s6', 'nb6')], null, { webProjects });
    await openRowMenu('s6');
    await click(query('chat-add-to-project-btn'));
    await click(document.querySelector<HTMLElement>('[data-testid="chat-project-pick-btn"][data-project-id="p2"]'));
    expect(query('project-share-confirm-dialog')).toBeNull();
    expect(webProjects.onAdd).toHaveBeenLastCalledWith('s6', 'p2');
  });

  it('shows the sidebar alert when the add fails', async () => {
    const webProjects = projectsProps({ onAdd: vi.fn(async () => false) });
    await mount(SESSIONS, null, { webProjects });
    await openRowMenu('s4');
    await click(query('chat-add-to-project-btn'));
    await click(document.querySelector<HTMLElement>('[data-testid="chat-project-pick-btn"][data-project-id="p2"]'));
    await click(query('project-share-confirm-btn'));
    expect(query('chat-project-error')?.textContent).toBe('Could not add the chat to Empty. Try again.');
  });

  it('marks the current project and offers Remove from it', async () => {
    const webProjects = projectsProps();
    await mount(SESSIONS, 's1', { webProjects });
    await openRowMenu('s1');
    await click(query('chat-add-to-project-btn'));
    const current = document.querySelector<HTMLElement>('[data-testid="chat-project-pick-btn"][data-project-id="p1"]');
    expect(current?.getAttribute('aria-selected') ?? current?.className).toBeTruthy();
    await click(query('chat-project-remove-btn'));
    expect(webProjects.onRemove).toHaveBeenCalledWith('s1', 'p1');
  });
});
