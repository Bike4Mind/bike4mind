// @vitest-environment jsdom
import type { ComponentProps } from 'react';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatSessionSummary } from '@shared/chat';
import type { HostConnectionState } from '@shared/hostConnection';
import { EMPTY_SIDEBAR_SECTIONS } from '@shared/sidebarSections';
import { chatBackedHostBridge, fakeHostInfo } from '../__fixtures__/chatBackedHostBridge';
import {
  allByTestId,
  byTestId,
  click,
  DESKTOP_VERSION,
  mountHostUi,
  settle,
  type MountedHostUi,
} from '../__fixtures__/mountHostUi';
import type { HostListingState } from './useChat';
import { SessionList } from './SessionList';
import { foldedParents, toggleFolded } from './nestedSessions';

vi.mock('./SessionBadge', () => ({ SessionBadge: () => null }));
window.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const HOST_ID = 'devbox';
const connected: HostConnectionState = {
  status: 'connected',
  info: { ...fakeHostInfo(HOST_ID), hostVersion: DESKTOP_VERSION },
  latencyMs: 5,
};
const offline: HostConnectionState = { status: 'offline', reason: 'unreachable', lastSeenAt: null };

const codeSession = (id: string, hostId: string | undefined): ChatSessionSummary =>
  ({
    id,
    title: `Task ${id}`,
    mode: 'code',
    messageCount: 1,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    project: { directory: hostId ? '/srv/app' : '/Users/me/app', name: 'app' },
    ...(hostId ? { hostId } : {}),
  }) as ChatSessionSummary;

function list(
  sessions: ChatSessionSummary[],
  hostListings?: ReadonlyMap<string, HostListingState>,
  onNewSessionOnHost: (hostId: string) => void = () => {},
  overrides: Partial<ComponentProps<typeof SessionList>> = {}
) {
  return (
    <SessionList
      sessions={sessions}
      mode="code"
      loading={false}
      activeId={null}
      statuses={new Map()}
      prSummaries={new Map()}
      collapsed={false}
      onToggleCollapsed={() => {}}
      onSelect={() => {}}
      onCreate={() => {}}
      onCreateInProject={() => {}}
      onCreateInSection={() => {}}
      onDelete={() => {}}
      onTogglePin={() => {}}
      onSetOrchestratorLabel={() => {}}
      onToggleArchived={() => {}}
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
      hostListings={hostListings}
      onNewSessionOnHost={onNewSessionOnHost}
      onAddProject={() => {}}
      {...overrides}
    />
  );
}

const rowOf = (title: string, within: ParentNode = document): HTMLElement => {
  const row = [...within.querySelectorAll<HTMLElement>('[data-testid="chat-session-item"]')].find(
    candidate => candidate.querySelector('[data-testid="chat-session-title-text"]')?.textContent === title
  );
  if (!row) throw new Error(`no row titled ${title}`);
  return row;
};
const rowBadge = (title: string, within?: ParentNode) =>
  rowOf(title, within).querySelector<HTMLElement>('[data-testid="host-badge"]');

async function search(query: string): Promise<void> {
  const input = byTestId('chat-search-input') as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, query);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await settle();
}

let mounted: MountedHostUi | undefined;
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
});

describe('sidebar with remote hosts', () => {
  it('draws no host chrome when only this computer exists', async () => {
    const bridge = chatBackedHostBridge();
    mounted = await mountHostUi(list([codeSession('a', undefined)]), bridge);
    await settle();
    expect(byTestId('host-badge')).toBeNull();
    expect(byTestId('host-new-menu-btn')).toBeNull();
    expect(byTestId('host-stale-note')).toBeNull();
    expect(byTestId('host-list-placeholder')).toBeNull();
    expect(allByTestId('host-project-frame')).toHaveLength(0);
  });

  it('badges the remote project only, and shows the New on a host menu', async () => {
    const bridge = chatBackedHostBridge({ remote: { hostId: HOST_ID, state: connected } });
    mounted = await mountHostUi(
      list([codeSession('a', undefined), codeSession('b', HOST_ID)], new Map([[HOST_ID, 'live']])),
      bridge
    );
    await settle();
    expect(allByTestId('host-badge')).toHaveLength(1);
    expect(byTestId('host-badge')?.dataset.hostId).toBe(HOST_ID);
    expect(byTestId('host-new-menu-btn')).not.toBeNull();
  });

  it('keeps cached sessions visible, marked stale and greyed, while the host is offline', async () => {
    const bridge = chatBackedHostBridge({ remote: { hostId: HOST_ID, state: offline } });
    mounted = await mountHostUi(list([codeSession('b', HOST_ID)], new Map([[HOST_ID, 'stale']])), bridge);
    await settle();
    expect(byTestId('host-stale-note')).not.toBeNull();
    expect(byTestId('host-project-frame')?.dataset.offline).toBe('true');
    expect(byTestId('chat-session-title-text')?.textContent).toBe('Task b');
  });

  it('shows skeleton rows while a host first list loads', async () => {
    const bridge = chatBackedHostBridge({ remote: { hostId: HOST_ID, state: connected } });
    mounted = await mountHostUi(list([], new Map([[HOST_ID, 'loading']])), bridge);
    await settle();
    expect(byTestId('host-list-placeholder')?.dataset.hostId).toBe(HOST_ID);
    expect(byTestId('chat-sessions-empty')).toBeNull();
  });

  it('draws no skeleton for a host that is not connecting, so a stuck host never loads forever', async () => {
    const failed = { status: 'failed', failure: { kind: 'sshFailed', detail: 'no route', stderrTail: '' } } as const;
    const bridge = chatBackedHostBridge({ remote: { hostId: HOST_ID, state: failed } });
    mounted = await mountHostUi(list([], new Map([[HOST_ID, 'stale']])), bridge);
    await settle();
    expect(byTestId('host-list-placeholder')).toBeNull();
  });

  it('starts a session on a connected host from the menu', async () => {
    const bridge = chatBackedHostBridge({ remote: { hostId: HOST_ID, state: connected } });
    const started: string[] = [];
    mounted = await mountHostUi(
      list([], undefined, id => started.push(id)),
      bridge
    );
    await click('host-new-menu-btn');
    await click(`host-new-session-${HOST_ID}`);
    expect(started).toEqual([HOST_ID]);
  });

  describe('host badge on rows outside a project group', () => {
    const remoteBridge = () => chatBackedHostBridge({ remote: { hostId: HOST_ID, state: connected } });

    it('badges a pinned remote row and leaves a pinned local row bare', async () => {
      mounted = await mountHostUi(
        list([
          { ...codeSession('r', HOST_ID), pinned: true },
          { ...codeSession('l', undefined), pinned: true },
        ]),
        remoteBridge()
      );
      await settle();
      const pinned = byTestId('sidebar-pinned') as HTMLElement;
      expect(rowBadge('Task r', pinned)?.dataset.hostId).toBe(HOST_ID);
      expect(rowBadge('Task l', pinned)).toBeNull();
    });

    it('badges a remote row filed in a custom section', async () => {
      mounted = await mountHostUi(
        list([codeSession('r', HOST_ID)], undefined, undefined, {
          userSections: { sections: [{ id: 's1', name: 'Work' }], assignments: { r: 's1' } },
        }),
        remoteBridge()
      );
      await settle();
      expect(rowBadge('Task r', byTestId('sidebar-section') as HTMLElement)?.dataset.hostId).toBe(HOST_ID);
    });

    it('badges a remote row found by issue number', async () => {
      mounted = await mountHostUi(list([{ ...codeSession('r', HOST_ID), title: 'Fix #1234' }]), remoteBridge());
      await search('#1234');
      expect(rowBadge('Fix #1234', byTestId('sidebar-ref-matches') as HTMLElement)?.dataset.hostId).toBe(HOST_ID);
    });

    it('badges an archived remote row once the archive is open', async () => {
      mounted = await mountHostUi(list([{ ...codeSession('r', HOST_ID), archived: true }]), remoteBridge());
      await click('sidebar-archived-btn');
      expect(rowBadge('Task r', byTestId('sidebar-archived') as HTMLElement)?.dataset.hostId).toBe(HOST_ID);
    });

    it('badges a remote conversation in chat mode, where nothing is grouped by project', async () => {
      const chat = { ...codeSession('r', HOST_ID), mode: 'chat', project: undefined } as ChatSessionSummary;
      mounted = await mountHostUi(list([chat], undefined, undefined, { mode: 'chat' }), remoteBridge());
      await settle();
      expect(rowBadge('Task r')?.dataset.hostId).toBe(HOST_ID);
    });

    it('keeps one badge on a remote project header and none on its rows, nested ones included', async () => {
      const child = { ...codeSession('c', HOST_ID), origin: { parentSessionId: 'p' } } as ChatSessionSummary;
      mounted = await mountHostUi(list([codeSession('p', HOST_ID), child]), remoteBridge());
      await settle();
      expect(allByTestId('chat-session-item')).toHaveLength(2);
      expect(allByTestId('host-badge')).toHaveLength(1);
      expect(byTestId('project-group-header')?.querySelector('[data-testid="host-badge"]')).not.toBeNull();
      expect(rowOf('Task c').closest('li')?.getAttribute('data-nest-depth')).toBe('1');
      expect(rowBadge('Task p')).toBeNull();
      expect(rowBadge('Task c')).toBeNull();
    });

    it('opens the host panel from a row badge without selecting the row', async () => {
      const onSelect = vi.fn();
      mounted = await mountHostUi(
        list([{ ...codeSession('r', HOST_ID), pinned: true }], undefined, undefined, { onSelect }),
        remoteBridge()
      );
      await settle();
      await act(async () => rowBadge('Task r')?.click());
      await settle();
      expect(byTestId('host-panel')).not.toBeNull();
      expect(onSelect).not.toHaveBeenCalled();
    });

    it('keeps the row from folding on an arrow key at its badge, but lets the sidebar shortcuts through', async () => {
      const parent = { ...codeSession('p', HOST_ID), mode: 'chat', project: undefined } as ChatSessionSummary;
      const child = { ...parent, id: 'c', title: 'Task c', origin: { parentSessionId: 'p' } } as ChatSessionSummary;
      mounted = await mountHostUi(list([parent, child], undefined, undefined, { mode: 'chat' }), remoteBridge());
      await settle();
      const badge = rowBadge('Task p') as HTMLElement;
      const press = (init: KeyboardEventInit) =>
        act(async () => {
          badge.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...init }));
        });
      try {
        expect(rowOf('Task c').closest('li')?.getAttribute('data-nest-depth')).toBe('1');
        await press({ key: 'ArrowLeft' });
        expect(foldedParents().has('p')).toBe(false);
        await press({ key: 'k', ctrlKey: true, metaKey: true });
        await settle();
        expect(document.activeElement).toBe(byTestId('chat-search-input'));
      } finally {
        for (const id of [...foldedParents()]) toggleFolded(id);
      }
    });
  });
});
