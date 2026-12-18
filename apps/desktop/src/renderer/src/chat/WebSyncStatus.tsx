import { useEffect, useRef, useState, type Ref } from 'react';
import IconButton from '@mui/joy/IconButton';
import Link from '@mui/joy/Link';
import Stack from '@mui/joy/Stack';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import type { ClaudeImportState } from '@shared/claudeImport';
import { ReloadIcon } from './icons';
import { timeAgo } from './prBarModel';

/**
 * Where the sidebar's Bike4Mind web sync stands. Web rows reach the list only through this sync
 * (main/claudeImport/WebSessionSync), never through the account menu's "Open Bike4Mind web".
 */
export type WebSyncLine =
  | { kind: 'off-now' }
  | { kind: 'off' }
  | { kind: 'offline'; ago: string | null }
  | { kind: 'syncing'; progress?: { done: number; total: number } }
  | { kind: 'failed'; error: string }
  | { kind: 'never' }
  | { kind: 'synced'; ago: string };

export interface WebSyncContext {
  online: boolean;
  /** Turned off from the first-run notice in this sidebar visit: says what that left behind. */
  offNow: boolean;
}

/** Precedence: signed out, off-now, off, offline, syncing, failed, never, synced. */
export function webSyncLine(
  state: ClaudeImportState | null,
  now: number,
  { online, offNow }: WebSyncContext = { online: true, offNow: false }
): WebSyncLine | null {
  if (!state?.signedIn) return null;
  const { web } = state;
  const ago = web.lastSyncAt ? timeAgo(web.lastSyncAt, now) : null;
  if (!web.settings.enabled) {
    if (offNow) return { kind: 'off-now' };
    // A probe that found no notebooks means there is nothing on the web to bring here.
    return state.hints.webNotebooks === 0 ? null : { kind: 'off' };
  }
  if (!online) return { kind: 'offline', ago };
  if (web.running)
    return web.progress && web.progress.total > 0 ? { kind: 'syncing', progress: web.progress } : { kind: 'syncing' };
  if (web.error) return { kind: 'failed', error: web.error };
  return ago ? { kind: 'synced', ago } : { kind: 'never' };
}

export function webSyncText(line: WebSyncLine): string {
  switch (line.kind) {
    case 'off-now':
      return 'Web chats stay here but stop updating.';
    case 'off':
      return 'Web conversations not synced';
    case 'offline':
      return line.ago ? `Offline - last synced ${line.ago}` : 'Offline - not synced yet';
    case 'syncing':
      return line.progress
        ? `Syncing from web - ${line.progress.done.toLocaleString()} of ${line.progress.total.toLocaleString()}`
        : 'Syncing from web...';
    case 'failed':
      return 'Could not sync from web';
    case 'never':
      return 'Not synced from web yet';
    case 'synced':
      return `Synced from web - ${line.ago}`;
  }
}

/** ms; the live region announces every text change, so a running count must not change it each notebook. */
export const LIVE_COUNT_INTERVAL_MS = 5_000;

/** `text`, except that while `counting` it changes at most once per LIVE_COUNT_INTERVAL_MS. */
function useThrottledWhileCounting(text: string, counting: boolean): string {
  const [shown, setShown] = useState(text);
  const shownAt = useRef(0);
  useEffect(() => {
    if (text === shown) return;
    const show = () => {
      shownAt.current = Date.now();
      setShown(text);
    };
    const wait = counting ? shownAt.current + LIVE_COUNT_INTERVAL_MS - Date.now() : 0;
    if (wait <= 0) return show();
    const timer = window.setTimeout(show, wait);
    return () => window.clearTimeout(timer);
  }, [text, counting, shown]);
  return counting ? shown : text;
}

// Fixed height so the line does not jump when the action switches between a link and an icon button.
// The off-now sentence alone may wrap: it is the only thing telling the user what turning off left.
const LINE_SX = {
  pl: 1,
  pr: 0.5,
  mt: 0.75,
  minHeight: 24,
  gap: 1,
  alignItems: 'center',
  justifyContent: 'space-between',
} as const;

/** Re-renders once a minute so "5m ago" keeps counting while the sidebar sits open. */
function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/** One quiet line above the session list; renders nothing when signed out. */
export function WebSyncStatus({
  state,
  online = true,
  offNow = false,
  onSyncNow,
  onTurnOn,
  turnOnRef,
}: {
  state: ClaudeImportState | null;
  online?: boolean;
  offNow?: boolean;
  onSyncNow: () => void;
  /** Turns web sync on, which starts the first sync (main's setWebSettings). */
  onTurnOn: () => void;
  /** The Turn on link, so turning sync off from the notice can put focus on the way back. */
  turnOnRef?: Ref<HTMLButtonElement>;
}) {
  const now = useMinuteClock();
  const line = webSyncLine(state, now, { online, offNow });
  const counting = line?.kind === 'syncing' && !!line.progress;
  const text = useThrottledWhileCounting(line ? webSyncText(line) : '', counting);
  if (!line) return null;

  const action = (label: string, onClick: () => void, testId: string, ref?: Ref<HTMLButtonElement>) => (
    <Link
      ref={ref}
      level="body-xs"
      component="button"
      color="neutral"
      underline="always"
      onClick={onClick}
      sx={{ flexShrink: 0, mr: 0.5 }}
      data-testid={testId}
    >
      {label}
    </Link>
  );

  const textNode = (
    <Typography
      level="body-xs"
      textColor={line.kind === 'failed' ? 'danger.plainColor' : 'text.tertiary'}
      noWrap={line.kind !== 'off-now'}
      aria-live="polite"
      sx={{ minWidth: 0 }}
      data-testid="sidebar-web-sync-text"
    >
      {text}
    </Typography>
  );

  return (
    <Stack
      direction="row"
      sx={{ ...LINE_SX, height: line.kind === 'off-now' ? 'auto' : 24 }}
      data-testid="sidebar-web-sync-status"
      data-kind={line.kind}
    >
      {/* Always the same tree, so the live region is not remounted (and missed) when a sync fails. */}
      <Tooltip
        title={line.kind === 'failed' ? line.error : ''}
        disableHoverListener={line.kind !== 'failed'}
        disableFocusListener={line.kind !== 'failed'}
        placement="bottom-start"
        variant="soft"
        size="sm"
      >
        {textNode}
      </Tooltip>
      {(line.kind === 'off' || line.kind === 'off-now') &&
        action('Turn on', onTurnOn, 'sidebar-web-sync-turn-on-btn', turnOnRef)}
      {line.kind === 'failed' && action('Try again', onSyncNow, 'sidebar-web-sync-now-btn')}
      {line.kind === 'never' && action('Sync now', onSyncNow, 'sidebar-web-sync-now-btn')}
      {line.kind === 'synced' && (
        <Tooltip title="Sync now" placement="right" variant="soft" size="sm">
          <IconButton
            size="sm"
            variant="plain"
            color="neutral"
            aria-label="Sync now"
            onClick={onSyncNow}
            sx={{ '--IconButton-size': '22px', minHeight: 22, color: 'text.tertiary' }}
            data-testid="sidebar-web-sync-now-btn"
          >
            <ReloadIcon />
          </IconButton>
        </Tooltip>
      )}
    </Stack>
  );
}
