import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import Button from '@mui/joy/Button';
import IconButton from '@mui/joy/IconButton';
import Link from '@mui/joy/Link';
import Sheet from '@mui/joy/Sheet';
import Skeleton from '@mui/joy/Skeleton';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import {
  CLAUDE_EXPORT_HELP_URL,
  type ClaudeImportKind,
  type ClaudeImportState,
  type SyncHintId,
} from '@shared/claudeImport';
import { useClaudeImport } from './ClaudeImportSettings';
import { ArrowRightIcon, CloseIcon } from './icons';
import { useOnline } from './useOnline';
import { WebSyncStatus } from './WebSyncStatus';
import claudeIcon from '../assets/claude.svg';
import bike4mindIcon from '../../favicon.png';

export interface EmptyCardOptions {
  code: boolean;
  chat: boolean;
  web: boolean;
}

export type SyncHintChoice = { kind: 'sidebar-empty'; options: EmptyCardOptions } | null;

/**
 * Keep onboarding in one empty-sidebar card; closing it must not reveal another prompt.
 */
export function pickSyncHint(state: ClaudeImportState | null, empty: boolean): SyncHintChoice {
  if (!state?.signedIn) return null;
  const { dismissed, codeSessions, webNotebooks } = state.hints;
  const open = (id: SyncHintId) => !dismissed.includes(id);
  const code = !state.code.settings.enabled && (codeSessions ?? 0) > 0;
  const web = !state.web.settings.enabled && (webNotebooks ?? 0) > 0;
  if (empty && open('sidebar-empty')) return { kind: 'sidebar-empty', options: { code, chat: true, web } };
  return null;
}

/**
 * The one-time notice that web sync came on by default: after the first completed sync that found
 * web chats, for a user who never chose, until this account closes it.
 */
export function showWebOnNotice(state: ClaudeImportState | null): boolean {
  if (!state?.signedIn) return false;
  const { web, hints } = state;
  return (
    web.settings.choice === null &&
    web.settings.enabled &&
    web.lastSyncAt !== null &&
    web.counts.found > 0 &&
    !hints.dismissed.includes('web-on')
  );
}

/** The first web sync is still running, so an empty list may only be empty for now. */
export function firstWebSyncRunning(state: ClaudeImportState | null): boolean {
  return !!state?.signedIn && state.web.settings.enabled && state.web.running && state.web.lastSyncAt === null;
}

const SKELETON_ROW_WIDTHS = ['78%', '62%', '70%'] as const;

function SessionListSkeleton() {
  return (
    <Stack spacing={1.25} sx={{ px: 1, py: 1 }} aria-hidden data-testid="sidebar-web-sync-skeleton">
      {SKELETON_ROW_WIDTHS.map(width => (
        <Skeleton key={width} variant="text" level="body-sm" sx={{ width }} />
      ))}
    </Stack>
  );
}

export function WebOnNotice({ onGotIt, onTurnOff }: { onGotIt: () => void; onTurnOff: () => void }) {
  return (
    <HintCard
      testId="sidebar-web-on-notice"
      heading="Your Bike4Mind web chats are here"
      onClose={onGotIt}
      closeLabel="Hide this notice"
    >
      <Typography level="body-xs" textColor="text.secondary">
        Chats from Bike4Mind web now show in this list, marked Web. Messages you send in them sync both ways.
      </Typography>
      <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
        <Button
          size="sm"
          variant="soft"
          color="primary"
          onClick={onGotIt}
          data-testid="sidebar-web-on-notice-got-it-btn"
        >
          Got it
        </Button>
        <Link
          level="body-xs"
          component="button"
          color="neutral"
          onClick={onTurnOff}
          data-testid="sidebar-web-on-notice-turn-off-btn"
        >
          Turn off sync
        </Link>
      </Stack>
    </HintCard>
  );
}

function HintCard({
  testId,
  heading,
  children,
  onClose,
  closeLabel,
}: {
  testId: string;
  heading: string;
  children: ReactNode;
  onClose: () => void;
  closeLabel: string;
}) {
  const headingId = useId();
  return (
    <Sheet
      variant="outlined"
      role="region"
      aria-labelledby={headingId}
      data-testid={testId}
      sx={{ mx: 0.5, my: 1, p: 1.5, borderRadius: 'md', bgcolor: 'background.surface', borderColor: 'divider' }}
    >
      <Stack direction="row" alignItems="flex-start" sx={{ position: 'relative' }}>
        <Stack spacing={1.25} sx={{ flex: 1, minWidth: 0 }}>
          <Typography id={headingId} level="title-sm" sx={{ pr: 3, lineHeight: 1.5 }}>
            {heading}
          </Typography>
          {children}
        </Stack>
        <IconButton
          size="sm"
          variant="plain"
          color="neutral"
          onClick={onClose}
          aria-label={closeLabel}
          data-testid={`${testId}-close-btn`}
          sx={{ position: 'absolute', top: -4, right: -4, minWidth: 28, minHeight: 28, color: 'text.tertiary' }}
        >
          <CloseIcon />
        </IconButton>
      </Stack>
    </Sheet>
  );
}

export interface SyncHintsViewProps {
  choice: SyncHintChoice;
  onDismiss: (id: SyncHintId) => void;
  onOpenSettings: (focus: ClaudeImportKind) => void;
  /** Turns web sync on and starts the first sync; progress then shows on the sidebar status line. */
  onTurnOnWeb: () => void;
  onOpenExportHelp: () => void;
}

export function SyncHintsView({
  choice,
  onDismiss,
  onOpenSettings,
  onTurnOnWeb,
  onOpenExportHelp,
}: SyncHintsViewProps) {
  if (!choice) return null;
  const { options } = choice;
  const option = (
    testId: string,
    label: string,
    description: string,
    focus: ClaudeImportKind,
    onClick: () => void = () => onOpenSettings(focus)
  ) => (
    <Button
      size="sm"
      variant="plain"
      color="neutral"
      onClick={onClick}
      startDecorator={<img src={focus === 'b4m-web' ? bike4mindIcon : claudeIcon} alt="" width={22} height={22} />}
      endDecorator={<ArrowRightIcon />}
      sx={{
        justifyContent: 'flex-start',
        textAlign: 'left',
        px: 1,
        py: 1,
        gap: 1,
        borderRadius: 'sm',
        fontWeight: 500,
        '& .MuiButton-startDecorator': { color: 'text.tertiary' },
        '& .MuiButton-endDecorator': { ml: 'auto', color: 'text.tertiary' },
      }}
      data-testid={testId}
    >
      <Stack sx={{ minWidth: 0 }}>
        <Typography level="body-sm" sx={{ fontWeight: 500 }}>
          {label}
        </Typography>
        <Typography level="body-xs" textColor="text.tertiary">
          {description}
        </Typography>
      </Stack>
    </Button>
  );
  return (
    <HintCard
      testId="sidebar-empty-sync-card"
      heading="Bring your chats along"
      onClose={() => onDismiss('sidebar-empty')}
      closeLabel="Hide these suggestions"
    >
      <Stack spacing={0.25} sx={{ mx: -0.5 }}>
        {options.code && option('sidebar-empty-sync-code-btn', 'Claude Code', 'Sync local sessions', 'claude-code')}
        {options.chat && option('sidebar-empty-sync-chat-btn', 'Claude', 'Import a claude.ai export', 'claude-chat')}
        {options.web && (
          <Stack direction="row" sx={{ alignItems: 'center' }}>
            <Stack sx={{ flex: 1, minWidth: 0 }}>
              {option('sidebar-empty-sync-web-btn', 'Bike4Mind web', 'Sync your web chats', 'b4m-web', onTurnOnWeb)}
            </Stack>
            <Link
              level="body-xs"
              color="neutral"
              component="button"
              onClick={() => onOpenSettings('b4m-web')}
              sx={{ flexShrink: 0, px: 1 }}
              data-testid="sidebar-empty-sync-web-settings-link"
            >
              Settings
            </Link>
          </Stack>
        )}
      </Stack>
      <Stack spacing={0.5} sx={{ pt: 1, borderTop: '1px solid', borderColor: 'divider' }}>
        <Typography level="body-xs" textColor="text.tertiary">
          Claude imports stay on this device.
        </Typography>
        {options.chat && (
          <Link
            level="body-xs"
            color="neutral"
            component="button"
            onClick={onOpenExportHelp}
            sx={{ alignSelf: 'flex-start' }}
            data-testid="sidebar-empty-sync-export-help-link"
          >
            How to export from Claude
          </Link>
        )}
      </Stack>
    </HintCard>
  );
}

/**
 * The sidebar's sync hint, kept live from main; `fallback` shows when there is none. `showWebSync`
 * adds the Bike4Mind web sync status line above it (chat lists only: web notebooks import as chats).
 */
export function SidebarSyncHints({
  empty,
  fallback = null,
  showWebSync = false,
  onOpenSettings,
}: {
  empty: boolean;
  fallback?: ReactNode;
  showWebSync?: boolean;
  onOpenSettings: (focus: ClaudeImportKind) => void;
}) {
  const [state, setState] = useClaudeImport();
  const online = useOnline();
  // Session-only: set by the notice's Turn off sync, cleared when the Chat sidebar next mounts.
  const [offNow, setOffNow] = useState(false);
  const turnOnRef = useRef<HTMLButtonElement>(null);
  const api = typeof window === 'undefined' ? undefined : window.b4m?.claudeImport;
  const choice = pickSyncHint(state, empty);

  const webEnabled = !!state?.signedIn && state.web.settings.enabled;
  useEffect(() => {
    // Turned back on anywhere (here or in Settings): a later "off" is the plain persistent line.
    if (!showWebSync || webEnabled) setOffNow(false);
  }, [showWebSync, webEnabled]);
  useEffect(() => {
    if (offNow) turnOnRef.current?.focus();
  }, [offNow]);

  const turnOnWeb = () => {
    setOffNow(false);
    void api?.setWebSettings({ enabled: true }).then(setState, () => {});
  };
  const dismissNotice = () => {
    void api?.dismissHint('web-on').then(setState, () => {});
    document
      .querySelector<HTMLElement>('[data-testid="sidebar-session-scroll"] [data-testid="chat-session-item"]')
      ?.focus();
  };
  const turnOffFromNotice = () => {
    if (!api) return;
    void api
      .setWebSettings({ enabled: false })
      .then(next => {
        setState(next);
        setOffNow(true);
        return api.dismissHint('web-on');
      })
      .then(setState, () => {});
  };

  // The empty-sidebar card already offers web sync; a second "not synced" line would repeat it.
  const webStatus =
    api && showWebSync && !(choice?.options.web && state && !state.web.settings.enabled) ? (
      <WebSyncStatus
        state={state}
        online={online}
        offNow={offNow}
        onSyncNow={() => void api.syncWeb().then(setState, () => {})}
        onTurnOn={turnOnWeb}
        turnOnRef={turnOnRef}
      />
    ) : null;
  const notice =
    api && showWebSync && showWebOnNotice(state) ? (
      <WebOnNotice onGotIt={dismissNotice} onTurnOff={turnOffFromNotice} />
    ) : null;
  if (api && showWebSync && empty && firstWebSyncRunning(state)) {
    return (
      <>
        {webStatus}
        <SessionListSkeleton />
      </>
    );
  }
  if (!api || !choice) {
    return (
      <>
        {webStatus}
        {notice}
        {fallback}
      </>
    );
  }

  return (
    <>
      {webStatus}
      {notice}
      <SyncHintsView
        choice={choice}
        onDismiss={id => void api.dismissHint(id).then(setState, () => {})}
        onOpenSettings={onOpenSettings}
        onTurnOnWeb={turnOnWeb}
        onOpenExportHelp={() => void window.b4m.shell.openExternal(CLAUDE_EXPORT_HELP_URL)}
      />
    </>
  );
}
