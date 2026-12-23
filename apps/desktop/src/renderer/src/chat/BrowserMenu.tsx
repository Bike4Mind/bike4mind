import { useId, useMemo, useState } from 'react';
import Alert from '@mui/joy/Alert';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import DialogContent from '@mui/joy/DialogContent';
import DialogTitle from '@mui/joy/DialogTitle';
import Divider from '@mui/joy/Divider';
import Dropdown from '@mui/joy/Dropdown';
import IconButton from '@mui/joy/IconButton';
import Menu from '@mui/joy/Menu';
import MenuButton from '@mui/joy/MenuButton';
import MenuItem from '@mui/joy/MenuItem';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';
import Stack from '@mui/joy/Stack';
import Switch from '@mui/joy/Switch';
import Typography from '@mui/joy/Typography';
import { COOKIE_RETENTION_MODES, type BrowserCookieState, type CookieRetention } from '@shared/browserCookies';
import { CookieImportDialog, ManageSitesDialog, type CookieDialogCopy, type CookieJarApi } from './CookieImportDialogs';
import { CheckIcon, ChevronRightIcon, MoreIcon } from './icons';
import { keepMenuOpen } from './keepMenuOpen';

const PANE_COPY: CookieDialogCopy = {
  testIdPrefix: 'chat-browser',
  signedInNotice:
    'The agent will then be signed in as you on those sites in the current cookie profile. Imported sign-ins last until you quit the app or clear the browser.',
  manageLead: sites =>
    `The agent is signed in as you on ${sites} site${sites === 1 ? '' : 's'} in the current cookie profile until you quit the app.`,
  clearNotice:
    'Clearing signs the browser out of everything, including any dev server the agent signed in to itself, and empties its cache and local storage.',
  clearLabel: 'Clear browser data',
};

const COOKIE_RETENTION_OPTIONS: Record<CookieRetention, { label: string; description: string }> = {
  'until-quit': { label: 'Until quit', description: 'Cookies are cleared when the app quits.' },
  shared: { label: 'Shared', description: 'All sessions share one cookie profile.' },
  'per-session': { label: 'Per session', description: 'Each session keeps its own cookie profile.' },
};

/**
 * Bringing the user's own Chrome sessions into the agent's browser.
 *
 * The entry point is a kebab in the pane's url bar, and it is the ONLY way an import happens:
 * there is no tool behind any of this, so the model can neither start one nor name a site for
 * one. The sites offered come from the user's own Chrome profile and never from the open page,
 * which is what stops "ask the user to click import" from being a way to pick the target.
 */
export function BrowserMenu({
  sessionId,
  state,
  historyEnabled,
  onHistory,
}: {
  sessionId: string | null;
  state: BrowserCookieState;
  /** The open conversation's local-history flag; null while none is open, which hides the row. */
  historyEnabled: boolean | null;
  onHistory: (enabled: boolean) => void;
}) {
  const [importing, setImporting] = useState(false);
  const [managing, setManaging] = useState(false);
  const [choosingRetention, setChoosingRetention] = useState(false);
  const retention = state.retention;

  const jar = useMemo<CookieJarApi | null>(() => {
    if (!sessionId) return null;
    const cookies = () => window.b4m.browser.cookies;
    const profile = { sessionId, retention };
    return {
      listProfiles: () => cookies().listProfiles(sessionId),
      listHosts: profileDir => cookies().listHosts(sessionId, profileDir),
      importSites: request => cookies().import(profile, request),
      forget: host => cookies().forget(profile, host),
      clear: () => cookies().clear(profile),
    };
  }, [sessionId, retention]);

  return (
    <>
      <Dropdown>
        <MenuButton
          slots={{ root: IconButton }}
          slotProps={{ root: { size: 'sm', variant: 'plain', color: 'neutral', 'data-testid': 'chat-browser-menu' } }}
          aria-label="Browser options"
        >
          <MoreIcon />
        </MenuButton>
        <Menu size="sm" placement="bottom-end" sx={{ maxWidth: 300 }}>
          <MenuItem
            disabled={!sessionId || !state.supported}
            onClick={() => setImporting(true)}
            data-testid="chat-browser-import-cookies"
            // Import reads Chrome's Keychain secret and copies the user's sign-ins, so app_* tools
            // refuse both this item and the portaled dialog below.
            data-agent-no-drive="the cookie import"
          >
            Import cookies from Chrome...
          </MenuItem>
          <MenuItem
            disabled={state.sites.length === 0}
            onClick={() => setManaging(true)}
            data-testid="chat-browser-manage-cookies"
          >
            Manage imported sites...
          </MenuItem>
          <MenuItem
            onClick={() => setChoosingRetention(true)}
            aria-haspopup="dialog"
            data-agent-no-drive="the cookie retention setting"
            data-testid="chat-browser-cookie-retention"
          >
            <Typography level="body-sm" sx={{ flex: 1 }}>
              Keep cookies
            </Typography>
            <Typography level="body-xs" textColor="text.secondary">
              {COOKIE_RETENTION_OPTIONS[state.retention].label}
            </Typography>
            <ChevronRightIcon />
          </MenuItem>
          {!state.supported && (
            <Typography level="body-xs" textColor="text.tertiary" sx={{ px: 1.5, py: 0.75, maxWidth: 280 }}>
              {state.unsupported}
            </Typography>
          )}
          {historyEnabled !== null && (
            <>
              <Divider />
              <LocalHistoryItem enabled={historyEnabled} onChange={onHistory} />
            </>
          )}
        </Menu>
      </Dropdown>

      {jar && (
        <>
          <CookieImportDialog open={importing} onClose={() => setImporting(false)} api={jar} copy={PANE_COPY} />
          <ManageSitesDialog
            open={managing}
            state={state}
            onClose={() => setManaging(false)}
            api={jar}
            copy={PANE_COPY}
          />
        </>
      )}
      {choosingRetention && (
        <CookieRetentionDialog retention={state.retention} onClose={() => setChoosingRetention(false)} />
      )}
    </>
  );
}

function CookieRetentionDialog({ retention, onClose }: { retention: CookieRetention; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const select = async (mode: CookieRetention) => {
    if (mode === retention) {
      onClose();
      return;
    }
    setBusy(true);
    setError('');
    try {
      await window.b4m.browser.cookies.setRetention(mode);
      onClose();
    } catch {
      setError('Could not change the cookie setting. Try again.');
      setBusy(false);
    }
  };

  return (
    <Modal open onClose={() => !busy && onClose()}>
      <ModalDialog sx={{ width: 360, maxWidth: '90vw' }} data-agent-no-drive="the cookie retention setting">
        <DialogTitle>Keep cookies</DialogTitle>
        <DialogContent sx={{ gap: 1 }}>
          <Typography level="body-sm">Changing this setting closes open browser tabs.</Typography>
          {error && (
            <Alert color="danger" size="sm" role="alert">
              {error}
            </Alert>
          )}
          <Stack spacing={0.5}>
            {COOKIE_RETENTION_MODES.map(mode => (
              <Button
                key={mode}
                variant={mode === retention ? 'soft' : 'plain'}
                color="neutral"
                aria-pressed={mode === retention}
                disabled={busy}
                onClick={() => void select(mode)}
                sx={{ justifyContent: 'space-between', textAlign: 'left', gap: 1 }}
              >
                <Stack>
                  <Typography level="body-sm">{COOKIE_RETENTION_OPTIONS[mode].label}</Typography>
                  <Typography level="body-xs" textColor="text.secondary">
                    {COOKIE_RETENTION_OPTIONS[mode].description}
                  </Typography>
                </Stack>
                {mode === retention && <CheckIcon />}
              </Button>
            ))}
          </Stack>
        </DialogContent>
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          disabled={busy}
          onClick={onClose}
          sx={{ alignSelf: 'end' }}
        >
          Cancel
        </Button>
      </ModalDialog>
    </Modal>
  );
}

/**
 * The open conversation's switch for the local search index. The row is the control, so the
 * Switch inside it is only a picture of the state and stays out of the tab order and the
 * accessibility tree.
 */
function LocalHistoryItem({ enabled, onChange }: { enabled: boolean; onChange: (enabled: boolean) => void }) {
  const helpId = useId();
  return (
    <MenuItem
      role="menuitemcheckbox"
      aria-checked={enabled}
      aria-describedby={helpId}
      onClick={event => {
        keepMenuOpen(event);
        onChange(!enabled);
      }}
      sx={{ alignItems: 'flex-start', gap: 1.5 }}
      data-testid="chat-browser-history-toggle"
    >
      <Stack sx={{ flex: 1, minWidth: 0 }}>
        <Typography level="body-sm">Keep visited pages in search</Typography>
        <Typography id={helpId} level="body-xs" textColor="text.tertiary">
          Add the pages this chat visits to the local search index.
        </Typography>
      </Stack>
      <Box component="span" aria-hidden sx={{ display: 'inline-flex', pt: 0.25, pointerEvents: 'none' }}>
        <Switch size="sm" checked={enabled} slotProps={{ input: { tabIndex: -1, readOnly: true } }} />
      </Box>
    </MenuItem>
  );
}
