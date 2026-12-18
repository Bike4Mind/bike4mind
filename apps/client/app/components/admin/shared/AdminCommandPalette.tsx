import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Button, Input, Modal, ModalClose, ModalDialog, Stack, Typography } from '@mui/joy';
import { useNavigate } from '@tanstack/react-router';
import { adminSettingPath } from '@bike4mind/common';
import { AdminTab } from '../adminSidebarConfig';
import { useStageHiddenSettingKeys } from '../useStageHiddenSettingKeys';
import { searchAdminSettings } from './adminSettingSearch';
import { adminTabToSlug } from '../adminTabSlugs';
import { adminOrganizationHref } from '../organizationsTabSearch';
import { useAdminEntitySearch } from './useAdminEntitySearch';
import { parseUserId } from '../Users/usersTabSearch';
import { adminFocusScope, adminSurface } from './adminStyles';
import {
  focusAdminSearch,
  isAdminChordEvent,
  isAdminOverlayOpen,
  isAdminShortcutEvent,
  onOpenAdminCommandPalette,
} from './adminKeyboard';

export type AdminCommand = {
  id: string;
  label: string;
  shortcut?: string;
  disabled?: boolean;
  /** Keep it out of the visible button strip when the page already shows its own control for it. */
  paletteOnly?: boolean;
  run: () => void;
};

// The button strip is a keyboard entry point, so it stays out of the page flow until it takes focus: nothing
// may render above a page's header (DESIGN_GUIDE "Page frame"). Pointer users open the palette from the
// sidebar's Cmd K hint.
const revealOnFocus = {
  '&:not(:focus-within)': {
    position: 'absolute',
    width: 1,
    height: 1,
    p: 0,
    m: '-1px',
    overflow: 'hidden',
    clip: 'rect(0 0 0 0)',
    whiteSpace: 'nowrap',
    border: 0,
  },
} as const;

const shortcuts = [
  ['Cmd/Ctrl+K', 'Open command palette'],
  ['/', 'Focus the current page search'],
  ['x', 'Toggle selection of the focused table row'],
  ['j / k', 'Focus the next / previous Feedback row; move between reports in the drawer'],
  ['Enter', 'Open the focused Feedback report'],
  ['i', 'Mark the focused Feedback report In progress'],
  ['c', 'Close the focused Feedback report with a resolution'],
  ['e', 'Email the focused Feedback reporter'],
  ['c', 'Adjust credits on a user profile'],
  ['s', 'Suspend the account on a user profile'],
  ['Cmd/Ctrl+S', 'Save the settings editor you are working in'],
  ['?', 'Show keyboard shortcuts'],
];

type SettingCommand = { id: string; label: string; href: string };

type PaletteProps = {
  commands?: AdminCommand[];
  onNavigate?: (tab: AdminTab) => void;
  canOpenTab?: (tab: AdminTab) => boolean;
  onOpenHelp?: () => void;
  enableEntitySearch?: boolean;
};

export function AdminCommandPalette(props: PaletteProps) {
  return props.enableEntitySearch ? <ConnectedPalette {...props} /> : <CommandPalette {...props} />;
}

function ConnectedPalette(props: PaletteProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const search = useAdminEntitySearch(searchQuery);
  const hiddenSettingKeys = useStageHiddenSettingKeys();
  const { canOpenTab } = props;
  const settingCommands = useMemo(() => {
    if (canOpenTab && !canOpenTab(AdminTab.AdminSettings)) return [];
    return searchAdminSettings(searchQuery, hiddenSettingKeys).map((definition): SettingCommand => ({
      id: `setting-${definition.key}`,
      label: `Setting: ${definition.name}`,
      href: adminSettingPath(definition.key),
    }));
  }, [searchQuery, hiddenSettingKeys, canOpenTab]);
  return (
    <CommandPalette {...props} entitySearch={search} onSearchQuery={setSearchQuery} settingCommands={settingCommands} />
  );
}

function CommandPalette({
  commands = [],
  onNavigate,
  canOpenTab = () => true,
  onOpenHelp,
  entitySearch,
  onSearchQuery,
  settingCommands = [],
}: PaletteProps & {
  settingCommands?: SettingCommand[];
  entitySearch?: ReturnType<typeof useAdminEntitySearch>;
  onSearchQuery?: (query: string) => void;
}) {
  const navigate = useNavigate();
  const rootRef = useRef<HTMLDivElement>(null);
  const commandTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(commandTimer.current), []);
  const [open, setOpen] = useState(false);
  const [help, setHelp] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const openPalette = useCallback(() => {
    setQuery('');
    setActive(0);
    setOpen(true);
  }, []);
  useEffect(() => {
    onSearchQuery?.(open ? query : '');
  }, [open, query, onSearchQuery]);
  const go = (tab: AdminTab) =>
    onNavigate ? onNavigate(tab) : navigate({ to: '/admin', search: { tab: adminTabToSlug(tab) } });
  const tabNavigation = [
    { id: 'users', label: 'Find users', tab: AdminTab.Users },
    { id: 'organizations', label: 'Find organizations', tab: AdminTab.Organizations },
    { id: 'settings', label: 'Open admin settings', tab: AdminTab.AdminSettings },
    { id: 'audit', label: 'Open audit log', tab: AdminTab.AuditLog },
  ];
  const navigation: AdminCommand[] = [
    ...tabNavigation
      .filter(({ tab }) => canOpenTab(tab))
      .map(({ id, label, tab }) => ({ id, label, run: () => go(tab) })),
    ...(onOpenHelp ? [{ id: 'help', label: 'Open Help Center', run: onOpenHelp }] : []),
    { id: 'shortcuts', label: 'Show keyboard shortcuts', run: () => setHelp(true) },
  ];
  // A user profile belongs to the Users tab.
  const userId = canOpenTab(AdminTab.Users) ? parseUserId(query.trim()) : undefined;
  const entityCommands: AdminCommand[] = (entitySearch?.results ?? []).flatMap(result => {
    const label = `${result.type === 'user' ? 'Users' : result.type === 'key' ? 'API keys' : 'Organizations'}: ${result.displayName} - ${result.secondary}`;
    const id = `${result.type}-${result.id}`;
    if (result.type === 'organization')
      return [{ id, label, run: () => navigate({ href: adminOrganizationHref(result.id) }) }];
    // A key without an owner has no profile to open.
    const ownerId = result.type === 'key' ? result.userId : result.id;
    if (!ownerId) return [];
    return [
      {
        id,
        label,
        run: () =>
          navigate({
            to: '/admin/users/$userId',
            params: { userId: ownerId },
            search: result.type === 'key' ? { tab: 'keys' } : {},
          }),
      },
    ];
  });
  const results: AdminCommand[] = [
    ...entityCommands,
    ...settingCommands.map(({ id, label, href }) => ({ id, label, run: () => navigate({ href }) })),
    ...(userId && !entityCommands.some(command => command.id === `user-${userId}`)
      ? [
          {
            id: 'user-id',
            label: `Open user ${userId}`,
            run: () => navigate({ to: '/admin/users/$userId', params: { userId } }),
          },
        ]
      : []),
    ...[...commands, ...navigation].filter(command => command.label.toLowerCase().includes(query.trim().toLowerCase())),
  ];
  const selected = results[Math.min(active, Math.max(0, results.length - 1))];
  const execute = (command: AdminCommand) => {
    if (command.disabled) return;
    setOpen(false);
    // Let the modal restore focus before a command focuses another control or opens a dialog.
    window.clearTimeout(commandTimer.current);
    commandTimer.current = window.setTimeout(command.run, 0);
  };

  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (isAdminOverlayOpen()) return;
      const key = event.key.toLowerCase();
      if (isAdminChordEvent(event) && key === 'k' && !event.shiftKey) {
        event.preventDefault();
        openPalette();
        return;
      }
      if (!isAdminShortcutEvent(event) || event.metaKey || event.ctrlKey) return;
      if (key === '?') {
        event.preventDefault();
        setHelp(true);
      } else if (key === '/') {
        const scope = rootRef.current?.closest<HTMLElement>('[data-admin-surface]');
        if (scope && focusAdminSearch(scope)) event.preventDefault();
      } else if (!event.shiftKey) {
        const command = commands.find(item => item.shortcut === key);
        if (command && !command.disabled) {
          event.preventDefault();
          command.run();
        }
      }
    };
    // Capture phase so the page search wins `/` over the sidebar filter's bubble listener (AdminSidebarNav),
    // which then only takes `/` when this page has no visible search.
    window.addEventListener('keydown', handleKey, true);
    return () => window.removeEventListener('keydown', handleKey, true);
  }, [commands, openPalette]);

  useEffect(() => onOpenAdminCommandPalette(openPalette), [openPalette]);

  useEffect(() => {
    if (open) document.getElementById(`admin-command-${selected?.id}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [open, selected?.id]);

  return (
    <Box ref={rootRef} data-testid="admin-command-strip" sx={{ ...adminFocusScope, ...revealOnFocus, p: 1 }}>
      <Stack direction="row" gap={1} flexWrap="wrap">
        <Button
          variant="outlined"
          color="neutral"
          size="sm"
          data-testid="admin-command-open-btn"
          aria-keyshortcuts="Meta+k Control+k"
          onClick={openPalette}
        >
          Commands (Cmd/Ctrl+K)
        </Button>
        <Button
          variant="plain"
          color="neutral"
          size="sm"
          data-testid="admin-shortcuts-open-btn"
          onClick={() => setHelp(true)}
        >
          Keyboard shortcuts (?)
        </Button>
        {commands
          .filter(command => !command.paletteOnly)
          .map(command => (
            <Button
              key={command.id}
              variant="plain"
              color="neutral"
              size="sm"
              data-testid={`admin-command-${command.id}-btn`}
              disabled={command.disabled}
              onClick={command.run}
            >
              {command.label}
              {command.shortcut ? ` (${command.shortcut})` : ''}
            </Button>
          ))}
      </Stack>
      <Modal open={open} onClose={() => setOpen(false)}>
        <ModalDialog
          aria-labelledby="admin-command-title"
          aria-describedby="admin-command-description"
          sx={{ ...adminSurface, width: 'min(36rem, 90vw)' }}
        >
          <ModalClose data-testid="admin-command-close-btn" aria-label="Close command palette" />
          <Typography id="admin-command-title" level="title-lg">
            Admin commands
          </Typography>
          <Typography id="admin-command-description" level="body-sm">
            {entitySearch
              ? 'Search by email, user or organization ID, key prefix, IP, billing customer ID, LLM provider user identifier or exact organization name.'
              : 'Navigate or open a current-record action. Paste a user ID to open its profile.'}
          </Typography>
          <Input
            autoFocus
            value={query}
            onChange={event => {
              setQuery(event.target.value);
              setActive(0);
            }}
            slotProps={{
              input: {
                role: 'combobox',
                'aria-label': 'Search admin commands and identifiers',
                'aria-expanded': true,
                'aria-autocomplete': 'list',
                'aria-controls': 'admin-command-results',
                'aria-activedescendant': selected ? `admin-command-${selected.id}` : undefined,
                'data-testid': 'admin-search-input',
              },
            }}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.repeat) return;
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                setActive(index =>
                  results.length ? (index + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length : 0
                );
              } else if (event.key === 'Enter' && selected && !selected.disabled) {
                event.preventDefault();
                execute(selected);
              }
            }}
          />
          <Box
            id="admin-command-results"
            role="listbox"
            aria-label="Admin commands"
            sx={{ overflowY: 'auto', maxHeight: '45vh' }}
          >
            {results.map(command => (
              <Button
                key={command.id}
                id={`admin-command-${command.id}`}
                role="option"
                aria-selected={selected?.id === command.id}
                variant={selected?.id === command.id ? 'soft' : 'plain'}
                color="neutral"
                fullWidth
                data-testid="admin-search-result"
                disabled={command.disabled}
                onClick={() => execute(command)}
                sx={{ justifyContent: 'flex-start' }}
              >
                {command.label}
              </Button>
            ))}
          </Box>
          {entitySearch?.loading && <Typography role="status">Searching identifiers...</Typography>}
          {entitySearch?.error === 'rateLimited' && (
            <Typography role="alert">Too many searches. Wait one minute, then edit the query to try again.</Typography>
          )}
          {entitySearch?.error === 'failed' && (
            <Typography role="alert">Search failed. Edit the query to try again.</Typography>
          )}
          {entitySearch?.validationError && <Typography role="alert">{entitySearch.validationError}</Typography>}
          {/* An empty list only means "no matches" when a search actually completed. */}
          {entitySearch
            ? !results.length &&
              !entitySearch.loading &&
              !entitySearch.error &&
              !entitySearch.validationError && (
                <Typography role="status">
                  No matches. Check the identifier or use an exact organization name.
                </Typography>
              )
            : !results.length && (
                <Typography role="status">No matching commands. Use the Users or Organizations page search.</Typography>
              )}
        </ModalDialog>
      </Modal>
      <Modal open={help} onClose={() => setHelp(false)}>
        <ModalDialog aria-labelledby="admin-shortcuts-title" sx={adminSurface}>
          <ModalClose data-testid="admin-shortcuts-close-btn" aria-label="Close keyboard shortcuts" />
          <Typography id="admin-shortcuts-title" level="title-lg">
            Admin keyboard shortcuts
          </Typography>
          {shortcuts.map(([key, label]) => (
            <Typography key={label} level="body-sm" data-testid={`admin-shortcut-${label}`}>
              <kbd>{key}</kbd>: {label}
            </Typography>
          ))}
          <Typography level="body-xs">
            Single-key shortcuts do not run in inputs or editable text. Feedback navigation and actions also work in its
            report drawer; other menus and dialogs pause shortcuts. Actions still require their normal preview, reason
            and confirmation.
          </Typography>
        </ModalDialog>
      </Modal>
    </Box>
  );
}
