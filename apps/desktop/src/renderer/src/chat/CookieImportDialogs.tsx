import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Alert from '@mui/joy/Alert';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Checkbox from '@mui/joy/Checkbox';
import DialogContent from '@mui/joy/DialogContent';
import DialogTitle from '@mui/joy/DialogTitle';
import Divider from '@mui/joy/Divider';
import IconButton from '@mui/joy/IconButton';
import Input from '@mui/joy/Input';
import Link from '@mui/joy/Link';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';
import Option from '@mui/joy/Option';
import Select from '@mui/joy/Select';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import {
  MAX_IMPORT_SITES,
  type ChromeCookieHost,
  type ChromeHostsResult,
  type ChromeProfile,
  type ChromeProfilesResult,
  type CookieImportResult,
  type CookieImportState,
} from '@shared/browserCookies';
import { TrashIcon, WarningIcon } from './icons';

/** Enough of the chooser to scroll, without a dialog that outgrows a short window. */
const LIST_HEIGHT = '16.25rem';

/** One cookie jar, as the dialogs reach it: the browser pane's or Bob's. */
export interface CookieJarApi {
  listProfiles(): Promise<ChromeProfilesResult>;
  listHosts(profileDir: string): Promise<ChromeHostsResult>;
  importSites(request: { profileDir: string; hosts: string[] }): Promise<CookieImportResult>;
  forget(host: string): Promise<CookieImportState>;
  clear(): Promise<CookieImportState>;
}

export interface CookieDialogCopy {
  /** `chat-browser` for the pane; every test id starts with it. */
  testIdPrefix: string;
  /** The import warning's last paragraph: who is signed in, where, and for how long. */
  signedInNotice: string;
  /** The manage dialog's lead line, given the number of imported sites. */
  manageLead: (sites: number) => string;
  /** What the clear button does, said before it is pressed. */
  clearNotice: string;
  clearLabel: string;
}

type Step = 'choose' | 'importing' | 'done';

function skipLabel(reason: string): string {
  if (reason === 'expired') return 'already expired';
  if (reason === 'unsupported-format') return 'stored in a format this build cannot read';
  if (reason === 'undecryptable') return 'could not be decrypted';
  return 'refused by the browser';
}

/**
 * Choosing which of the user's Chrome sites to import, then importing them.
 *
 * Two steps on purpose. Choosing reads host names out of Chrome's database, which are stored in
 * the clear - no decryption and no Keychain prompt. Only the second step asks macOS to unlock
 * the key, by which time the user has already seen exactly which sites it will be used on.
 */
export function CookieImportDialog({
  open,
  onClose,
  api,
  copy,
}: {
  open: boolean;
  onClose: () => void;
  api: CookieJarApi;
  copy: CookieDialogCopy;
}) {
  const id = (suffix: string) => `${copy.testIdPrefix}-${suffix}`;
  const [step, setStep] = useState<Step>('choose');
  const [profiles, setProfiles] = useState<ChromeProfile[]>([]);
  const [profileDir, setProfileDir] = useState('');
  const [hosts, setHosts] = useState<ChromeCookieHost[]>([]);
  const [picked, setPicked] = useState<string[]>([]);
  const [filter, setFilter] = useState('');
  // Folded away until asked for. The list is every site this profile has a cookie for, which is
  // the user's browsing history - enumerating it on screen to ask permission to read it would
  // be its own disclosure, and with everything ticked there is nothing to do in it by default.
  const [listOpen, setListOpen] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<CookieImportResult | null>(null);
  const hostRequest = useRef(0);

  const loadHosts = useCallback(
    async (dir: string) => {
      const request = ++hostRequest.current;
      setHosts([]);
      setPicked([]);
      setError('');
      let found: ChromeHostsResult | null;
      try {
        found = await api.listHosts(dir);
      } catch {
        found = null;
      }
      if (request !== hostRequest.current) return;
      if (!found || !found.ok) {
        setError(found ? found.message : 'Could not read the sites in this profile.');
        return;
      }
      setHosts(found.hosts);
      // Everything ticked, because taking the whole profile is what this is normally for. The
      // ticks are still what the import reads, so narrowing it is unticking rather than a
      // different code path.
      setPicked(found.hosts.map(host => host.host));
    },
    [api]
  );

  useEffect(() => {
    if (!open) return;
    let live = true;
    setStep('choose');
    setResult(null);
    setProfiles([]);
    setProfileDir('');
    setHosts([]);
    setPicked([]);
    setFilter('');
    setError('');
    setListOpen(false);
    void (async () => {
      const found = await api.listProfiles().catch(() => null);
      if (!live) return;
      if (!found || !found.ok) {
        setProfiles([]);
        setError(found ? found.message : 'Could not read your Chrome profiles.');
        return;
      }
      setProfiles(found.profiles);
      const first = found.profiles.find(profile => profile.primary) ?? found.profiles[0];
      setProfileDir(first?.dir ?? '');
      if (first) await loadHosts(first.dir);
    })();
    return () => {
      live = false;
      hostRequest.current += 1;
    };
    // Only on opening: reloading on an api identity change would wipe the user's ticks.
  }, [open]);

  const runImport = useCallback(async () => {
    setStep('importing');
    try {
      setResult(await api.importSites({ profileDir, hosts: picked }));
      setStep('done');
    } catch {
      setError('Could not import cookies into this profile.');
      setStep('choose');
    }
  }, [api, profileDir, picked]);

  const shown = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return needle ? hosts.filter(host => host.host.includes(needle)) : hosts;
  }, [hosts, filter]);

  const toggle = (host: string) =>
    setPicked(current =>
      current.includes(host) ? current.filter(entry => entry !== host) : [...current, host].slice(0, MAX_IMPORT_SITES)
    );

  return (
    <Modal open={open} onClose={onClose}>
      <ModalDialog
        sx={{ width: '28.75rem', maxWidth: '90vw' }}
        data-testid={id('cookies-dialog')}
        data-agent-no-drive="the cookie import"
      >
        <DialogTitle>Import cookies from Chrome</DialogTitle>
        <DialogContent sx={{ gap: 1.5 }}>
          {step === 'done' && result ? (
            <ImportOutcome result={result} testIdPrefix={copy.testIdPrefix} />
          ) : (
            <Stack spacing={1.5}>
              {error && (
                <Alert color="danger" variant="soft" size="sm" data-testid={id('cookies-error')}>
                  {error}
                </Alert>
              )}
              {profiles.length > 1 && (
                <Select
                  size="sm"
                  value={profileDir}
                  onChange={(_event, value) => {
                    if (typeof value !== 'string') return;
                    setProfileDir(value);
                    void loadHosts(value);
                  }}
                  slotProps={{ button: { 'data-testid': id('cookies-profile') } }}
                >
                  {profiles.map(profile => (
                    <Option key={profile.dir} value={profile.dir}>
                      {profile.name}
                    </Option>
                  ))}
                </Select>
              )}
              {profiles.length === 1 && (
                <Typography level="body-xs" textColor="text.tertiary">
                  From your Chrome profile {profiles[0].name}.
                </Typography>
              )}
              <Stack direction="row" alignItems="center" spacing={1}>
                <Typography level="body-sm" sx={{ flex: 1, minWidth: 0 }} data-testid={id('cookies-summary')}>
                  {picked.length === hosts.length
                    ? `Every site in this profile (${hosts.length})`
                    : `${picked.length} of ${hosts.length} sites`}
                </Typography>
                <Link
                  level="body-xs"
                  component="button"
                  onClick={() => setListOpen(isOpen => !isOpen)}
                  data-testid={id('cookies-toggle-list')}
                >
                  {listOpen ? 'Hide sites' : 'Choose sites'}
                </Link>
              </Stack>
              {listOpen && (
                <Stack direction="row" spacing={1} alignItems="center">
                  <Input
                    size="sm"
                    placeholder="Filter sites"
                    value={filter}
                    onChange={event => setFilter(event.target.value)}
                    sx={{ flex: 1, minWidth: 0 }}
                    slotProps={{ input: { 'data-testid': id('cookies-filter') } }}
                  />
                  <Link
                    level="body-xs"
                    component="button"
                    onClick={() => setPicked(picked.length === hosts.length ? [] : hosts.map(host => host.host))}
                    data-testid={id('cookies-select-all')}
                  >
                    {picked.length === hosts.length ? 'None' : 'All'}
                  </Link>
                </Stack>
              )}
              <Box
                sx={{
                  display: listOpen ? 'block' : 'none',
                  height: LIST_HEIGHT,
                  overflowY: 'auto',
                  border: '1px solid',
                  borderColor: 'divider',
                  borderRadius: 'sm',
                  p: 1,
                }}
              >
                <Stack spacing={0.25}>
                  {shown.map(host => (
                    <Checkbox
                      key={host.host}
                      size="sm"
                      checked={picked.includes(host.host)}
                      onChange={() => toggle(host.host)}
                      label={
                        <Typography level="body-sm" noWrap>
                          {host.host}{' '}
                          <Typography level="body-xs" textColor="text.tertiary">
                            ({host.cookies})
                          </Typography>
                        </Typography>
                      }
                      slotProps={{ input: { 'data-testid': id(`cookies-site-${host.host}`) } }}
                    />
                  ))}
                  {shown.length === 0 && !error && (
                    <Typography level="body-xs" textColor="text.tertiary">
                      No sites to show.
                    </Typography>
                  )}
                </Stack>
              </Box>
              <Alert color="warning" variant="soft" size="sm" startDecorator={<WarningIcon />}>
                <Stack spacing={0.5}>
                  <Typography level="body-xs">
                    {picked.length === 0
                      ? 'No sites are selected, so nothing would be imported. Choose sites to pick some back.'
                      : picked.length === hosts.length
                        ? `Every site this Chrome profile holds a cookie for - ${hosts.length} of them - will be imported. Choose sites to narrow it.`
                        : `${picked.length} of ${hosts.length} sites will be imported. Only those are read; the rest of your Chrome cookies are never decrypted.`}
                  </Typography>
                  <Typography level="body-xs">
                    macOS will ask for your login password to unlock the Chrome key. {copy.signedInNotice}
                  </Typography>
                </Stack>
              </Alert>
            </Stack>
          )}
        </DialogContent>
        <Stack direction="row" spacing={1} justifyContent="flex-end" sx={{ pt: 1 }}>
          <Button size="sm" variant="outlined" color="neutral" onClick={onClose} data-testid={id('cookies-close')}>
            {step === 'done' ? 'Close' : 'Cancel'}
          </Button>
          {step !== 'done' && (
            <Button
              size="sm"
              color="warning"
              loading={step === 'importing'}
              disabled={picked.length === 0}
              onClick={() => void runImport()}
              data-testid={id('cookies-confirm')}
            >
              Import {picked.length > 0 ? `${picked.length} site${picked.length === 1 ? '' : 's'}` : ''}
            </Button>
          )}
        </Stack>
      </ModalDialog>
    </Modal>
  );
}

function ImportOutcome({ result, testIdPrefix }: { result: CookieImportResult; testIdPrefix: string }) {
  if (!result.ok) {
    return (
      <Alert color="danger" variant="soft" size="sm" data-testid={`${testIdPrefix}-cookies-failed`}>
        {result.message}
      </Alert>
    );
  }
  const total = result.imported.reduce((sum, site) => sum + site.cookies, 0);
  return (
    <Stack spacing={1} data-testid={`${testIdPrefix}-cookies-imported`}>
      <Typography level="body-sm">
        Imported {total} cookie{total === 1 ? '' : 's'} for {result.imported.length} site
        {result.imported.length === 1 ? '' : 's'}.
      </Typography>
      <Stack spacing={0.25}>
        {result.imported.map(site => (
          <Typography key={site.host} level="body-xs" textColor="text.tertiary">
            {site.host} - {site.cookies}
          </Typography>
        ))}
      </Stack>
      {result.skipped.length > 0 && (
        <Stack spacing={0.25}>
          {result.skipped.map(skip => (
            <Typography key={skip.reason} level="body-xs" textColor="text.tertiary">
              {skip.cookies} left behind: {skipLabel(skip.reason)}.
            </Typography>
          ))}
        </Stack>
      )}
    </Stack>
  );
}

/** What has been imported, with a way to take one site back out, or to empty the jar. */
export function ManageSitesDialog({
  open,
  state,
  onClose,
  api,
  copy,
}: {
  open: boolean;
  state: CookieImportState;
  onClose: () => void;
  api: Pick<CookieJarApi, 'forget' | 'clear'>;
  copy: CookieDialogCopy;
}) {
  const id = (suffix: string) => `${copy.testIdPrefix}-${suffix}`;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const run = async (work: () => Promise<CookieImportState>) => {
    setBusy(true);
    setError('');
    try {
      await work();
    } catch {
      setError('Could not update cookies in this profile.');
    } finally {
      setBusy(false);
    }
  };

  // Removing the last site closes this on its own: there is nothing left for it to manage, and
  // leaving an empty dialog up would read as a failure rather than as the thing having worked.
  return (
    <Modal open={open && state.sites.length > 0} onClose={onClose}>
      <ModalDialog sx={{ width: '26.25rem', maxWidth: '90vw' }} data-testid={id('sites-dialog')}>
        <DialogTitle>Imported sites</DialogTitle>
        <DialogContent sx={{ gap: 1.5 }}>
          <Stack spacing={1}>
            {error && (
              <Alert color="danger" size="sm" data-testid={id('sites-error')}>
                {error}
              </Alert>
            )}
            <Typography level="body-xs" textColor="text.tertiary">
              {copy.manageLead(state.sites.length)}
            </Typography>
            {/* The names ARE shown here, unlike anywhere else: this is the screen the user opened
                to act on them one by one, so withholding them would leave nothing to act on. It
                scrolls because a whole profile is hundreds of rows. */}
            <Stack spacing={0.5} sx={{ maxHeight: '17.5rem', overflowY: 'auto' }}>
              {state.sites.map(site => (
                <Stack key={site.host} direction="row" alignItems="center" spacing={1}>
                  <Stack sx={{ flex: 1, minWidth: 0 }}>
                    <Typography level="body-sm" noWrap>
                      {site.host}
                    </Typography>
                    <Typography level="body-xs" textColor="text.tertiary">
                      {site.cookies} cookie{site.cookies === 1 ? '' : 's'} from {site.profile}
                    </Typography>
                  </Stack>
                  <IconButton
                    size="sm"
                    variant="plain"
                    color="danger"
                    disabled={busy}
                    aria-label={`Remove ${site.host}`}
                    onClick={() => void run(() => api.forget(site.host))}
                    data-testid={id(`forget-${site.host}`)}
                  >
                    <TrashIcon />
                  </IconButton>
                </Stack>
              ))}
            </Stack>
            <Divider />
            <Typography level="body-xs" textColor="text.tertiary">
              {copy.clearNotice}
            </Typography>
          </Stack>
        </DialogContent>
        <Stack direction="row" spacing={1} justifyContent="flex-end" sx={{ pt: 1 }}>
          <Button size="sm" variant="outlined" color="neutral" onClick={onClose}>
            Close
          </Button>
          <Button
            size="sm"
            color="danger"
            loading={busy}
            onClick={() => void run(() => api.clear())}
            data-testid={id('clear-cookies')}
          >
            {copy.clearLabel}
          </Button>
        </Stack>
      </ModalDialog>
    </Modal>
  );
}
