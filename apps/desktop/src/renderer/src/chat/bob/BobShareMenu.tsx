import { useEffect, useRef, useState } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import IconButton from '@mui/joy/IconButton';
import Input from '@mui/joy/Input';
import Menu from '@mui/joy/Menu';
import MenuItem from '@mui/joy/MenuItem';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { BobApi, BobResult, BobShare, BobVisibility } from '@shared/bob';
import { ExternalLink } from '../ExternalLink';
import { bobIconButtonSx, bobMenuItemSx, bobMenuSx, bobStatusPillSx } from './bobStyles';

type CopyState = 'idle' | 'copied' | 'refused';

type ShareState =
  | { status: 'idle' }
  | { status: 'publishing' }
  | { status: 'shared'; share: BobShare; copy: CopyState }
  | { status: 'refused'; message: string };

const VISIBILITY_WORDS: Record<BobVisibility, string> = {
  private: 'Private',
  organization: 'Organization',
};

function useLive() {
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  return live;
}

const COPIED_MS = 2500;

function ShareGlyph() {
  return (
    <Box
      component="svg"
      viewBox="0 0 24 24"
      aria-hidden
      sx={{ width: '1.125rem', height: '1.125rem', fill: 'none', stroke: 'currentColor', strokeWidth: 1.75 }}
    >
      <path
        d="M12 15V4m0 0L8 8m4-4 4 4M5 12v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Box>
  );
}

/**
 * Prepares the report or comparison's web copy without creating a new access grant.
 * Shared by the report view and the comparison view. The menu stays mounted while closed so
 * its actions remain reachable by testid.
 */
export function BobShareMenu({
  publish,
  testId = 'bob-share',
}: {
  publish: () => Promise<BobResult<{ share: BobShare }>>;
  testId?: string;
}) {
  const [state, setState] = useState<ShareState>({ status: 'idle' });
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const live = useLive();
  const closeMenu = () => setAnchor(null);
  const shared = state.status === 'shared';

  useEffect(() => {
    if (state.status !== 'shared' || state.copy !== 'copied') return;
    const timer = setTimeout(
      () => setState(previous => (previous.status === 'shared' ? { ...previous, copy: 'idle' } : previous)),
      COPIED_MS
    );
    return () => clearTimeout(timer);
  }, [state]);

  const share = async () => {
    closeMenu();
    setState({ status: 'publishing' });
    let result: BobResult<{ share: BobShare }>;
    try {
      result = await publish();
    } catch {
      result = { ok: false, kind: 'failed', error: 'Publishing failed.' };
    }
    if (!live.current) return;
    setState(
      result.ok ? { status: 'shared', share: result.share, copy: 'idle' } : { status: 'refused', message: result.error }
    );
  };

  const copy = (url: string) => {
    closeMenu();
    const setCopy = (copy: CopyState) => {
      if (live.current) setState(previous => (previous.status === 'shared' ? { ...previous, copy } : previous));
    };
    Promise.resolve()
      .then(() => navigator.clipboard.writeText(url))
      .then(
        () => setCopy('copied'),
        () => setCopy('refused')
      );
  };

  return (
    <Stack spacing={0.75} alignItems="flex-end" data-testid={testId}>
      <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" justifyContent="flex-end" useFlexGap>
        {shared && (
          <Box sx={bobStatusPillSx} data-testid={`${testId}-visibility`}>
            {VISIBILITY_WORDS[state.share.visibility]}
          </Box>
        )}
        {shared && state.copy === 'copied' && (
          <Box sx={bobStatusPillSx} role="status" data-testid={`${testId}-copied`}>
            Link copied
          </Box>
        )}
        <IconButton
          variant="plain"
          color="neutral"
          aria-label="Share"
          aria-haspopup="menu"
          aria-expanded={anchor ? true : undefined}
          disabled={state.status === 'publishing'}
          onClick={event => setAnchor(current => (current ? null : event.currentTarget))}
          sx={{ ...bobIconButtonSx, position: 'relative' }}
          data-testid={`${testId}-trigger`}
        >
          <ShareGlyph />
          {shared && (
            <Box
              aria-hidden
              sx={{
                position: 'absolute',
                top: '-0.25rem',
                right: '-0.25rem',
                width: '0.625rem',
                height: '0.625rem',
                borderRadius: '50%',
                bgcolor: 'var(--bob-accent)',
                boxShadow: '0 0 0 2px var(--bob-page)',
              }}
            />
          )}
        </IconButton>
        <Menu
          disablePortal
          keepMounted
          open={!!anchor}
          anchorEl={anchor}
          onClose={closeMenu}
          placement="bottom-end"
          sx={bobMenuSx}
        >
          <MenuItem sx={bobMenuItemSx} disabled={state.status === 'publishing'} onClick={() => void share()}>
            <span className="bob-menu-title" data-testid={`${testId}-btn`}>
              {shared ? 'Refresh web copy' : 'Prepare web copy'}
            </span>
            <span className="bob-menu-desc">
              {shared
                ? 'Publish the latest version again.'
                : "Preparing may restore a deleted copy. The web link uses the copy's existing access settings."}
            </span>
          </MenuItem>
          {shared && (
            <MenuItem sx={bobMenuItemSx} onClick={() => copy(state.share.url)} data-testid={`${testId}-copy-btn`}>
              <span className="bob-menu-title">Copy web link</span>
              <span className="bob-menu-desc">Put the link on your clipboard.</span>
            </MenuItem>
          )}
          {shared && (
            <MenuItem sx={bobMenuItemSx} onClick={closeMenu}>
              <span className="bob-menu-title">
                <ExternalLink href={state.share.url} testId={`${testId}-open`}>
                  Open on the web
                </ExternalLink>
              </span>
              <span className="bob-menu-desc">View it in your browser.</span>
            </MenuItem>
          )}
        </Menu>
      </Stack>
      {shared && state.share.republished && (
        <Typography level="body-xs" textColor="text.tertiary" data-testid={`${testId}-republished`}>
          The earlier copy was gone, so Bob published it again.
        </Typography>
      )}
      {shared && state.copy === 'refused' && (
        <Input
          size="sm"
          readOnly
          value={state.share.url}
          onFocus={event => event.currentTarget.querySelector('input')?.select()}
          slotProps={{ input: { 'data-testid': `${testId}-manual-link` } as Record<string, string> }}
        />
      )}
      {state.status === 'refused' && (
        <Typography level="body-xs" color="warning" role="status" data-testid={`${testId}-refused`}>
          {state.message}
        </Typography>
      )}
    </Stack>
  );
}

type DownloadState = { status: 'idle' | 'saving' | 'saved' } | { status: 'failed'; message: string };

/** Saves the report's Markdown through a save dialog that main runs. */
export function BobDownloadButton({ runId, api }: { runId: string; api: Pick<BobApi, 'downloadReport'> }) {
  const [state, setState] = useState<DownloadState>({ status: 'idle' });
  const live = useLive();

  const download = async () => {
    setState({ status: 'saving' });
    let result: Awaited<ReturnType<BobApi['downloadReport']>>;
    try {
      result = await api.downloadReport(runId);
    } catch {
      result = { ok: false, kind: 'failed', error: 'The report could not be saved.' };
    }
    if (!live.current) return;
    if (!result.ok) setState({ status: 'failed', message: result.error });
    else setState({ status: result.saved ? 'saved' : 'idle' });
  };

  return (
    <Stack spacing={0.75} data-testid="bob-download">
      <Button
        size="sm"
        variant="outlined"
        color="neutral"
        loading={state.status === 'saving'}
        onClick={() => void download()}
        title="A .md file for docs, notes or an AI chat."
        data-testid="bob-download-md-btn"
      >
        Download Markdown
      </Button>
      {state.status === 'saved' && (
        <Typography level="body-xs" role="status" data-testid="bob-download-saved">
          Saved
        </Typography>
      )}
      {state.status === 'failed' && (
        <Typography level="body-xs" color="warning" role="status" data-testid="bob-download-failed">
          {state.message}
        </Typography>
      )}
    </Stack>
  );
}
