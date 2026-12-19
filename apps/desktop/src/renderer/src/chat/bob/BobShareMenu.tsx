import { useEffect, useRef, useState } from 'react';
import Button from '@mui/joy/Button';
import Chip from '@mui/joy/Chip';
import Input from '@mui/joy/Input';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { BobApi, BobResult, BobShare, BobVisibility } from '@shared/bob';
import { ExternalLink } from '../ExternalLink';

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

/**
 * Prepares the report or comparison's web copy without creating a new access grant.
 * Shared by the report view and the comparison view.
 */
export function BobShareMenu({
  publish,
  testId = 'bob-share',
}: {
  publish: () => Promise<BobResult<{ share: BobShare }>>;
  testId?: string;
}) {
  const [state, setState] = useState<ShareState>({ status: 'idle' });
  const live = useLive();

  const share = async () => {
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
    <Stack spacing={0.75} data-testid={testId}>
      <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          loading={state.status === 'publishing'}
          onClick={() => void share()}
          data-testid={`${testId}-btn`}
        >
          {state.status === 'shared' ? 'Refresh web copy' : 'Prepare web copy'}
        </Button>
        {state.status === 'shared' && (
          <>
            <Chip size="sm" variant="soft" data-testid={`${testId}-visibility`}>
              {VISIBILITY_WORDS[state.share.visibility]}
            </Chip>
            <Button size="sm" variant="soft" onClick={() => copy(state.share.url)} data-testid={`${testId}-copy-btn`}>
              Copy web link
            </Button>
            <ExternalLink href={state.share.url} testId={`${testId}-open`}>
              Open on the web
            </ExternalLink>
          </>
        )}
      </Stack>
      <Typography level="body-xs" textColor="text.tertiary">
        Preparing may restore a deleted copy. The web link uses the copy's existing access settings.
      </Typography>
      {state.status === 'shared' && state.share.republished && (
        <Typography level="body-xs" textColor="text.tertiary" data-testid={`${testId}-republished`}>
          The earlier copy was gone, so Bob published it again.
        </Typography>
      )}
      {state.status === 'shared' && state.copy === 'copied' && (
        <Typography level="body-xs" role="status" data-testid={`${testId}-copied`}>
          Link copied
        </Typography>
      )}
      {state.status === 'shared' && state.copy === 'refused' && (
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
