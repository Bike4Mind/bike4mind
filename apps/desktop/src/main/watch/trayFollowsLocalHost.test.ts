import { describe, expect, it, vi } from 'vitest';
import type { MenuItemConstructorOptions } from 'electron';
import type { ChatMessage, ChatSessionStatusEvent, ChatSessionSummary } from '@shared/chat';
import { fakeHostClient } from '../localHost/__fixtures__/fakeHostClient';
import { LocalSessionFeed } from '../localHost/LocalSessionFeed';
import { trayPresentation, type TrayPresentation } from './trayPresentation';
import { followLocalSessions, WatchService } from './WatchService';

const electron = vi.hoisted(() => ({ templates: [] as MenuItemConstructorOptions[][] }));

vi.mock('electron', () => ({
  Tray: vi.fn(function Tray() {
    return {
      setImage: vi.fn(),
      setTitle: vi.fn(),
      setToolTip: vi.fn(),
      setContextMenu: vi.fn(),
      popUpContextMenu: vi.fn(),
      on: vi.fn(),
      destroy: vi.fn(),
    };
  }),
  Menu: {
    buildFromTemplate: (template: MenuItemConstructorOptions[]) => {
      electron.templates.push(template);
      return { on: vi.fn() };
    },
  },
}));

const { createTrayController } = await import('./tray');

const HOST = 'local';
const T0 = Date.parse('2026-12-01T10:00:00.000Z');

function session(id: string, parentId: string | null): ChatSessionSummary {
  return {
    id,
    title: `Title ${id}`,
    createdAt: new Date(T0 - 60_000).toISOString(),
    updatedAt: new Date(T0 - 60_000).toISOString(),
    messageCount: 1,
    ...(parentId ? { origin: { parentSessionId: parentId } } : {}),
  } as ChatSessionSummary;
}

function parked(approvalId: string): ChatMessage {
  return {
    id: `m-${approvalId}`,
    role: 'assistant',
    content: '',
    timestamp: new Date(T0).toISOString(),
    toolCalls: [
      {
        id: `c-${approvalId}`,
        name: 'bash',
        input: { command: 'ls' },
        status: 'awaiting-approval',
        approvalId,
        approvalDetail: '$ ls',
      },
    ],
  } as unknown as ChatMessage;
}

/**
 * The menu-bar item end to end from the local host connection: a scripted host, the real feed,
 * watch service and tray controller, wired as registerWatch wires them.
 */
function setup() {
  const host = fakeHostClient(HOST);
  let statuses: ChatSessionStatusEvent[] = [];
  const messages = new Map<string, ChatMessage[]>();
  host.handle('session/list', () => ({ sessions: [session('root', null), session('agent', 'root')] }));
  host.handle('session/statuses', () => ({ statuses }));
  host.handle('session/turnCursor', () => ({ turn: { phase: 'preparing', turnStart: { epoch: 'epoch-1', seq: 0 } } }));
  host.handle('session/subscribe', () => ({ cursor: { epoch: 'epoch-1', seq: 0 } }));
  host.handle('session/unsubscribe', () => ({}));
  host.handle('session/get', params => {
    const { sessionId } = params as { sessionId: string };
    return {
      session: { ...session(sessionId, null), messages: messages.get(sessionId) ?? [] },
      cursor: { epoch: 'epoch-1', seq: 0 },
    };
  });
  host.handle('request/respond', () => ({}));

  let connected = false;
  const connectionListeners = new Set<(connected: boolean) => void>();
  const feed = new LocalSessionFeed({
    client: host.client,
    hostId: HOST,
    connection: {
      connected: () => connected,
      servesTurnCursor: () => true,
      onChanged: listener => {
        connectionListeners.add(listener);
        return () => connectionListeners.delete(listener);
      },
    },
    log: vi.fn(),
  });
  const service = new WatchService({
    available: () => feed.available(),
    listSessions: () => feed.listSessions(),
    sessionStatuses: () => feed.sessionStatuses(),
    sessionMessages: sessionId => feed.sessionMessages(sessionId),
    respondToApproval: (approvalId, answer) => feed.respondToApproval(approvalId, answer),
    warn: vi.fn(),
    now: () => T0,
  });
  feed.start();
  followLocalSessions(service, feed);
  service.start();

  const tray = createTrayController({ idle: {}, working: {}, 'needs-you': {}, done: {} } as never, {
    respond: (approvalId, decision) => void service.respond(approvalId, decision),
    focus: vi.fn(),
    action: vi.fn(),
    menuOpened: vi.fn(),
  });
  const shown = (): TrayPresentation => trayPresentation(service.snapshot(), false);
  const settle = async () => {
    for (let round = 0; round < 5; round += 1) {
      await new Promise(resolve => setTimeout(resolve, 0));
      await service.settled();
    }
  };
  return {
    host,
    service,
    tray,
    shown,
    settle,
    messages,
    setStatuses(next: ChatSessionStatusEvent[]) {
      statuses = next;
    },
    async setConnected(next: boolean) {
      connected = next;
      for (const listener of connectionListeners) listener(next);
      await settle();
    },
  };
}

const approvals = (presentation: TrayPresentation) =>
  presentation.items.filter(item => item.kind === 'approval').map(item => item.approvalId);

describe('the menu-bar item on the local host connection', () => {
  it('follows status notifications from the host', async () => {
    const { host, shown, settle, messages, setConnected } = setup();
    await setConnected(true);
    expect(shown().title).toBe('');

    messages.set('agent', [parked('approval-1')]);
    host.notify('session/statusChanged', { event: { sessionId: 'agent', status: 'needs-action' } });
    await settle();
    expect(shown().title).toBe('1 needs you');
    expect(approvals(shown())).toEqual(['approval-1']);

    host.notify('session/statusChanged', { event: { sessionId: 'agent', status: 'processing' } });
    await settle();
    expect(shown().title).toBe('');
    expect(approvals(shown())).toEqual([]);
  });

  it('answers a tray approval through request/respond', async () => {
    const { host, tray, shown, settle, messages, setConnected } = setup();
    await setConnected(true);
    messages.set('agent', [parked('approval-1')]);
    host.notify('session/statusChanged', { event: { sessionId: 'agent', status: 'needs-action' } });
    await settle();

    tray.render(shown());
    const menu = electron.templates.at(-1) ?? [];
    const approval = menu.find(
      item => Array.isArray(item.submenu) && item.submenu.some(sub => sub.label === 'Approve once')
    );
    const approveOnce = (approval?.submenu as MenuItemConstructorOptions[]).find(sub => sub.label === 'Approve once');
    approveOnce?.click?.(undefined as never, undefined, undefined as never);
    await settle();

    expect(host.calls('request/respond')).toEqual([
      { kind: 'approval', requestId: 'approval-1', answer: { decision: 'once' } },
    ]);
  });

  it('shows no stale counts while the host is away, and resyncs when it reconnects', async () => {
    const { host, shown, settle, messages, setConnected, setStatuses } = setup();
    await setConnected(true);
    messages.set('agent', [parked('approval-1')]);
    host.notify('session/statusChanged', { event: { sessionId: 'agent', status: 'needs-action' } });
    await settle();
    expect(shown().title).toBe('1 needs you');

    await setConnected(false);
    expect(shown().title).toBe('');
    expect(approvals(shown())).toEqual([]);
    expect(shown().items[0]).toEqual({ kind: 'header', label: "Connecting to this computer's sessions\u2026" });

    // While away the approval was answered and the root started asking: no notification says so.
    messages.set('agent', []);
    messages.set('root', [parked('approval-2')]);
    setStatuses([
      { sessionId: 'agent', status: 'processing' },
      { sessionId: 'root', status: 'needs-action' },
    ]);
    await setConnected(true);
    expect(shown().title).toBe('1 needs you');
    expect(approvals(shown())).toEqual(['approval-2']);
  });
});
