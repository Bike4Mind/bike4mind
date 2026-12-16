import { useEffect, useState, type ReactNode } from 'react';
import Box from '@mui/joy/Box';
import List from '@mui/joy/List';
import ListItemButton from '@mui/joy/ListItemButton';
import Sheet from '@mui/joy/Sheet';
import Typography from '@mui/joy/Typography';
import {
  webSyncSettings,
  type ChatImportOrigin,
  type ClaudeImportState,
  type SyncHintId,
  type WebSyncChoice,
} from '@shared/claudeImport';
import { ClaudeImportSettings } from '../chat/ClaudeImportSettings';
import { DeleteSessionDialog } from '../chat/DeleteSessionDialog';
import { ImportedBadge } from '../chat/ImportedBadge';
import { SidebarSyncHints } from '../chat/SyncHints';
import { SIDEBAR_DEFAULT_WIDTH } from '../chat/sidebarWidth';
import type { Story, StoryDefault } from './ladleTypes';

export default { title: 'Web sync sidebar' } satisfies StoryDefault;

/*
 * The Chat sidebar's Bike4Mind web sync states with a stubbed import bridge, so each can be seen
 * without a signed-in account. The rows are a stand-in for SessionList; the status line, notice,
 * skeletons and chips are the real components. "Turn off sync" and "Turn on" work against the stub.
 */

const MINUTE = 60_000;

function stateWith({
  signedIn = true,
  choice = null as WebSyncChoice,
  running = false,
  progress,
  lastSyncAt = null as string | null,
  found = 4,
  error,
  dismissed = ['sidebar-empty'] as SyncHintId[],
}: {
  signedIn?: boolean;
  choice?: WebSyncChoice;
  running?: boolean;
  progress?: { done: number; total: number };
  lastSyncAt?: string | null;
  found?: number;
  error?: string;
  dismissed?: SyncHintId[];
} = {}): ClaudeImportState {
  const counts = { found, imported: found, skipped: 0, failed: 0 };
  return {
    signedIn,
    hints: { dismissed, codeSessions: 0, webNotebooks: found },
    code: {
      settings: { enabled: false, sourceFolder: null, projects: 'all', includeSubagents: false },
      sourceFolder: '~/.claude/projects',
      running: false,
      lastSyncAt: null,
      lastSyncMs: null,
      counts: { found: 0, imported: 0, skipped: 0, failed: 0 },
      forked: 0,
      projects: [],
    },
    chat: { watchFolder: null, running: false, lastImport: null },
    web: {
      settings: webSyncSettings(choice),
      running,
      ...(progress ? { progress } : {}),
      lastSyncAt,
      lastSyncMs: lastSyncAt ? 1_200 : null,
      counts,
      forked: 0,
      ...(error ? { error } : {}),
    },
  };
}

const ago = (minutes: number) => new Date(Date.now() - minutes * MINUTE).toISOString();

const web = (forked = false): ChatImportOrigin => ({
  kind: 'b4m-web',
  sourceId: 'nb',
  importedAt: '',
  sourceUpdatedAt: '',
  ...(forked ? { forkedAt: ago(30) } : {}),
});

type Row = { title: string; origin?: ChatImportOrigin };

const ROWS: Row[] = [
  { title: 'Q3 pricing analysis', origin: web() },
  { title: 'Refactor the upload hook' },
  { title: 'Trip itinerary for Lisbon', origin: web() },
  { title: 'Draft release notes', origin: web() },
  { title: 'Why is the build slow?' },
  { title: 'Onboarding email copy', origin: web() },
];

const LOCAL_ROWS: Row[] = [{ title: 'Refactor the upload hook' }, { title: 'Why is the build slow?' }];

/** Installs a stub `window.b4m` before the sidebar's effects read it, and keeps its state live. */
function Bridge({
  initial,
  offline = false,
  children,
}: {
  initial: ClaudeImportState;
  offline?: boolean;
  children: ReactNode;
}) {
  const [ready] = useState(() => {
    let current = initial;
    const listeners = new Set<(state: ClaudeImportState) => void>();
    const update = (next: ClaudeImportState) => {
      current = next;
      listeners.forEach(listener => listener(current));
      return current;
    };
    Object.assign(window, {
      b4m: {
        ...(window as { b4m?: object }).b4m,
        shell: { openExternal: async () => undefined },
        chat: { inspectWorktreeRemoval: async () => null },
        claudeImport: {
          getState: async () => current,
          onStateChanged: (listener: (state: ClaudeImportState) => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          dismissHint: async (id: SyncHintId) =>
            update({ ...current, hints: { ...current.hints, dismissed: [...current.hints.dismissed, id] } }),
          setWebSettings: async ({ enabled }: { enabled?: boolean }) =>
            update({ ...current, web: { ...current.web, settings: webSyncSettings(enabled ? 'on' : 'off') } }),
          syncWeb: async () => update({ ...current, web: { ...current.web, lastSyncAt: new Date().toISOString() } }),
        },
      },
    });
    return true;
  });
  useEffect(() => {
    if (!offline) return undefined;
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => false });
    window.dispatchEvent(new Event('offline'));
    return () => {
      delete (window.navigator as { onLine?: boolean }).onLine;
      window.dispatchEvent(new Event('online'));
    };
  }, [offline]);
  return ready ? children : null;
}

function Sidebar({ rows }: { rows: Row[] }) {
  const empty = rows.length === 0;
  const fallback = (
    <Typography level="body-xs" textColor="text.tertiary" sx={{ px: 1 }} data-testid="chat-sessions-empty">
      No conversations yet.
    </Typography>
  );
  return (
    <Box sx={{ display: 'flex', height: '100vh', minHeight: 520 }}>
      <Sheet
        sx={{ width: SIDEBAR_DEFAULT_WIDTH, flexShrink: 0, p: 1, borderRight: '1px solid', borderColor: 'divider' }}
        data-testid="sidebar-session-scroll"
      >
        <Typography level="title-sm" sx={{ px: 1, py: 1 }}>
          Chat
        </Typography>
        <SidebarSyncHints empty={empty} fallback={empty ? fallback : null} showWebSync onOpenSettings={() => {}} />
        {!empty && (
          <List size="sm" sx={{ '--ListItem-radius': '6px' }}>
            {rows.map(row => (
              <ListItemButton key={row.title} data-testid="chat-session-item">
                <Typography level="body-sm" noWrap sx={{ minWidth: 0 }}>
                  {row.title}
                </Typography>
                {row.origin && <ImportedBadge origin={row.origin} />}
              </ListItemButton>
            ))}
          </List>
        )}
      </Sheet>
      <Box sx={{ flex: 1, bgcolor: 'background.body' }} />
    </Box>
  );
}

const sidebar =
  (initial: ClaudeImportState, rows: Row[], offline = false) =>
  () => (
    <Bridge initial={initial} offline={offline}>
      <Sidebar rows={rows} />
    </Bridge>
  );

export const FirstSyncEmptyList: Story = sidebar(stateWith({ running: true, progress: { done: 12, total: 340 } }), []);
export const FirstSyncWithRows: Story = sidebar(stateWith({ running: true, progress: { done: 12, total: 340 } }), ROWS);
export const FirstRunNotice: Story = sidebar(stateWith({ lastSyncAt: ago(0) }), ROWS);
export const SyncedIdle: Story = sidebar(
  stateWith({ lastSyncAt: ago(5), dismissed: ['sidebar-empty', 'web-on'] }),
  ROWS
);
export const NoWebChats: Story = sidebar(stateWith({ lastSyncAt: ago(0), found: 0 }), []);
export const SyncError: Story = sidebar(
  stateWith({
    lastSyncAt: ago(5),
    error: 'Could not read your notebooks from Bike4Mind web.',
    dismissed: ['sidebar-empty', 'web-on'],
  }),
  ROWS
);
export const OfflineSyncedBefore: Story = sidebar(
  stateWith({ lastSyncAt: ago(5), dismissed: ['sidebar-empty', 'web-on'] }),
  ROWS,
  true
);
export const OfflineNeverSynced: Story = sidebar(stateWith({ found: 0 }), LOCAL_ROWS, true);
export const TurnedOffLater: Story = sidebar(
  stateWith({ choice: 'off', lastSyncAt: ago(60), dismissed: ['sidebar-empty', 'web-on'] }),
  LOCAL_ROWS
);
export const LocalCopyChip: Story = sidebar(stateWith({ lastSyncAt: ago(5), dismissed: ['sidebar-empty', 'web-on'] }), [
  { title: 'Q3 pricing analysis', origin: web() },
  { title: 'Q3 pricing (local copy)', origin: web(true) },
]);
export const SignedOut: Story = sidebar(stateWith({ signedIn: false }), LOCAL_ROWS);

export const RemoveWebChatDialog: Story = () => (
  <Bridge initial={stateWith()}>
    <DeleteSessionDialog
      sessionId="web-chat"
      title="Q3 pricing analysis"
      inspectWorktrees={false}
      webChat
      onDelete={() => {}}
      onClose={() => {}}
    />
  </Bridge>
);

export const SettingsWebSection: Story = () => {
  const [state, setState] = useState(() => stateWith({ lastSyncAt: ago(5) }));
  return (
    <Bridge initial={state}>
      <Box sx={{ maxWidth: 720, p: 3 }}>
        <ClaudeImportSettings state={state} onState={setState} loadError={null} onRetry={() => {}} focus="b4m-web" />
      </Box>
    </Bridge>
  );
};
