import { useEffect, useMemo, useRef, useState } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import type { BobCookiesApi, BobFailure, BobResult } from '@shared/bob';
import type { CookieImportState } from '@shared/browserCookies';
import { SIGNED_IN_READS_ENABLED } from '@shared/signedInReads';
import {
  CookieImportDialog,
  ManageSitesDialog,
  type CookieDialogCopy,
  type CookieJarApi,
} from '../CookieImportDialogs';
import { isMac } from '../platform';
import { BOB_TYPE, bobSecondaryButtonSx } from './bobStyles';

const BOB_COPY: CookieDialogCopy = {
  testIdPrefix: 'bob',
  signedInNotice:
    'Bob will then read those sites signed in as you. Imported sign-ins last until you quit the app or clear them here.',
  manageLead: sites => `Bob reads ${sites} site${sites === 1 ? '' : 's'} signed in as you until you quit the app.`,
  clearNotice:
    "Clearing signs Bob out of every site and empties its cache and local storage. The browser pane's sign-ins are not touched.",
  clearLabel: 'Clear Bob sign-ins',
};

const smallInk = { ...BOB_TYPE.small, color: 'var(--bob-ink-2)' } as const;

const refused = (failure: BobFailure) => ({ ok: false as const, failure: 'failed' as const, message: failure.error });

/** Bob's jar in the shape the shared dialogs take; every state it answers with lands in `onState`. */
export function bobCookieJar(cookies: BobCookiesApi, onState: (state: CookieImportState) => void): CookieJarApi {
  const settle = async (pending: Promise<BobResult<{ state: CookieImportState }>>) => {
    const result = await pending;
    if (!result.ok) throw new Error(result.error);
    onState(result.state);
    return result.state;
  };
  return {
    listProfiles: async () => {
      const result = await cookies.profiles();
      return result.ok ? { ok: true, profiles: result.profiles } : refused(result);
    },
    listHosts: async profileDir => {
      const result = await cookies.hosts({ profileDir });
      return result.ok ? { ok: true, hosts: result.hosts } : refused(result);
    },
    importSites: async request => {
      const result = await cookies.importSites(request);
      if (!result.ok) return refused(result);
      onState(result.state);
      return { ok: true, state: result.state, imported: result.imported, skipped: result.skipped };
    },
    forget: host => settle(cookies.forget({ host })),
    clear: () => settle(cookies.clear()),
  };
}

/** The start screen's way into Bob's signed-in jar. macOS only: Chrome's cookies are read through its Keychain. */
export function BobSignedInSites({ cookies, onChange }: { cookies: BobCookiesApi; onChange?: () => void }) {
  return isMac && SIGNED_IN_READS_ENABLED ? <SignedInSites cookies={cookies} onChange={onChange} /> : null;
}

function SignedInSites({ cookies, onChange }: { cookies: BobCookiesApi; onChange?: () => void }) {
  const [state, setState] = useState<CookieImportState | null>(null);
  const [dialog, setDialog] = useState<'import' | 'manage' | null>(null);
  const changed = useRef(onChange);
  changed.current = onChange;
  const jar = useMemo(
    () =>
      bobCookieJar(cookies, next => {
        setState(next);
        changed.current?.();
      }),
    [cookies]
  );

  useEffect(() => {
    let live = true;
    cookies.state().then(
      result => {
        if (live && result.ok) setState(result.state);
      },
      () => {}
    );
    return () => {
      live = false;
    };
  }, [cookies]);

  if (!state) return null;
  const sites = state.sites.length;
  return (
    <Box
      sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, maxWidth: '34.5rem' }}
      data-testid="bob-signed-in"
      data-agent-no-drive="the cookie import"
    >
      {state.supported ? (
        <Button
          variant="plain"
          onClick={() => setDialog('import')}
          sx={bobSecondaryButtonSx}
          data-testid="bob-import-cookies"
        >
          Import cookies from Chrome...
        </Button>
      ) : (
        <Box sx={smallInk} data-testid="bob-import-unsupported">
          {state.unsupported}
        </Box>
      )}
      {sites > 0 && (
        <>
          <Button
            variant="plain"
            onClick={() => setDialog('manage')}
            sx={bobSecondaryButtonSx}
            data-testid="bob-manage-sites"
          >
            Manage imported sites...
          </Button>
          <Box sx={smallInk} data-testid="bob-signed-in-count">
            {`Signed in on ${sites} site${sites === 1 ? '' : 's'}`}
          </Box>
        </>
      )}
      <CookieImportDialog open={dialog === 'import'} onClose={() => setDialog(null)} api={jar} copy={BOB_COPY} />
      <ManageSitesDialog
        open={dialog === 'manage'}
        state={state}
        onClose={() => setDialog(null)}
        api={jar}
        copy={BOB_COPY}
      />
    </Box>
  );
}
