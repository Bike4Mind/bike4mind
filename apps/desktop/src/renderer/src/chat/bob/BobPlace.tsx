import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import Alert from '@mui/joy/Alert';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import CircularProgress from '@mui/joy/CircularProgress';
import FormControl from '@mui/joy/FormControl';
import FormHelperText from '@mui/joy/FormHelperText';
import FormLabel from '@mui/joy/FormLabel';
import Input from '@mui/joy/Input';
import LinearProgress from '@mui/joy/LinearProgress';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { BobApi, BobFailure, BobQuota, BobRun } from '@shared/bob';
import { useAccountSelection } from '../../credits/useAccountSelection';
import { ExternalLink } from '../ExternalLink';
import { thinScrollbarSx } from '../layout';
import { BobReport } from './BobReport';
import { BobSidebar, type BobStartedRun } from './BobSidebar';
import { readOpenRun, writeOpenRun } from './runMemory';
import { formatElapsed, siteHost } from './siteHost';
import { useBobRun, type BobRunStop } from './useBobRun';

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const timeFormat = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });

const STOP_LINES: Partial<Record<BobRunStop['reason'], string>> = {
  'timed-out': 'Bob is taking longer than usual. The read goes on; check again in a moment.',
  'signed-out': 'You are signed out. Sign in again to keep watching this read.',
  'account-switched': 'The account changed while this read was open.',
  unavailable: 'Bob is not available on this server right now.',
};

function CenteredState({
  title,
  body,
  action,
  testId,
}: {
  title: string;
  body?: ReactNode;
  action?: ReactNode;
  testId: string;
}) {
  return (
    <Stack
      spacing={0.75}
      sx={{ maxWidth: '28rem', mx: 'auto', mt: 12, px: 2, textAlign: 'center', alignItems: 'center' }}
      data-testid={testId}
    >
      <Typography level="title-md">{title}</Typography>
      {body && (
        <Typography level="body-sm" textColor="text.tertiary" sx={{ overflowWrap: 'anywhere' }}>
          {body}
        </Typography>
      )}
      {action && (
        <Stack direction="row" spacing={1} sx={{ pt: 1 }}>
          {action}
        </Stack>
      )}
    </Stack>
  );
}

function quotaLine(quota: BobQuota): string {
  if (quota.left > 0) return `${quota.left} of ${quota.limit} reads left today.`;
  const next = quota.nextSlotAt ? new Date(quota.nextSlotAt) : null;
  return next && !Number.isNaN(next.getTime())
    ? `No reads left today. The next one frees up at ${timeFormat.format(next)}.`
    : 'No reads left today.';
}

function BobStart({ api, onStarted }: { api: BobApi; onStarted: (runId: string, url: string) => void }) {
  const { selection } = useAccountSelection();
  const payer = selection?.selected ?? null;
  const [url, setUrl] = useState('');
  const [starting, setStarting] = useState(false);
  const [failure, setFailure] = useState<BobFailure | null>(null);
  const [quota, setQuota] = useState<BobQuota | null>(null);
  const [quotaError, setQuotaError] = useState<string | null>(null);
  const latest = useRef(api);
  latest.current = api;

  // Read again whenever the payer changes: the quota is the selected account's.
  useEffect(() => {
    let live = true;
    latest.current.quota().then(
      result => {
        if (!live) return;
        setQuota(result.ok ? result.quota : null);
        setQuotaError(result.ok ? null : result.error);
      },
      (error: unknown) => live && setQuotaError(messageOf(error))
    );
    return () => {
      live = false;
    };
  }, [payer?.id]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = url.trim();
    if (!trimmed || starting) return;
    setStarting(true);
    setFailure(null);
    let result: Awaited<ReturnType<BobApi['start']>>;
    try {
      result = await api.start({ url: trimmed });
    } catch (error) {
      result = { ok: false, kind: 'failed', error: messageOf(error) };
    }
    if (result.ok) {
      onStarted(result.runId, trimmed);
      return;
    }
    setFailure(result);
    setStarting(false);
  };

  const urlError = failure?.field === 'url' ? failure.error : null;
  const formError = failure && !urlError ? failure : null;

  return (
    <Stack spacing={2.5} sx={{ maxWidth: '32rem', mx: 'auto', mt: 10, width: '100%' }} data-testid="bob-start">
      <Stack spacing={0.5}>
        <Typography level="h3">Have Bob read a site</Typography>
        <Typography level="body-sm" textColor="text.tertiary">
          A panel of readers goes through the site and reports where visitors get lost. A read takes a few minutes.
        </Typography>
      </Stack>
      <form onSubmit={event => void submit(event)} noValidate>
        <Stack spacing={1.5}>
          <FormControl error={!!urlError}>
            <FormLabel>Website</FormLabel>
            <Input
              value={url}
              placeholder="acme.io"
              autoFocus
              disabled={starting}
              onChange={event => {
                setUrl(event.target.value);
                if (urlError) setFailure(null);
              }}
              slotProps={{ input: { 'data-testid': 'bob-url-input', 'aria-label': 'Website' } }}
            />
            {urlError && <FormHelperText data-testid="bob-url-error">{urlError}</FormHelperText>}
          </FormControl>
          <Stack direction="row" spacing={1.5} alignItems="center">
            <Button type="submit" loading={starting} disabled={!url.trim()} data-testid="bob-start-btn">
              Start reading
            </Button>
            <Stack sx={{ minWidth: 0 }}>
              {payer && (
                <Typography level="body-xs" textColor="text.secondary" noWrap data-testid="bob-billing">
                  {`Billed to ${payer.name}`}
                </Typography>
              )}
              {quota && (
                <Typography level="body-xs" textColor="text.tertiary" data-testid="bob-quota">
                  {quotaLine(quota)}
                  {quota.lowCredits ? ' Your credits may not cover a full read.' : ''}
                </Typography>
              )}
              {!quota && quotaError && (
                <Typography level="body-xs" textColor="text.tertiary" data-testid="bob-quota-error">
                  {quotaError}
                </Typography>
              )}
            </Stack>
          </Stack>
        </Stack>
      </form>
      {formError && (
        <Alert
          color={formError.kind === 'refused' ? 'warning' : 'danger'}
          variant="soft"
          data-testid={formError.kind === 'refused' ? 'bob-start-refusal' : 'bob-start-error'}
        >
          {formError.error}
        </Alert>
      )}
    </Stack>
  );
}

/** Milliseconds since `from`, re-rendered each second while `ticking`. */
function useElapsed(from: string, ticking: boolean): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  const start = Date.parse(from);
  return Number.isNaN(start) ? null : now - start;
}

function BobReadingProgress({
  run,
  stopped,
  onRetry,
}: {
  run: BobRun;
  stopped: BobRunStop | null;
  onRetry: () => void;
}) {
  const elapsed = useElapsed(run.createdAt, !stopped);
  const done = run.progress?.done ?? 0;
  const total = run.progress?.total ?? 0;
  return (
    <Stack spacing={2.5} sx={{ maxWidth: '32rem', mx: 'auto', mt: 10, width: '100%' }} data-testid="bob-reading">
      <Stack spacing={0.5}>
        <Typography level="body-xs" textColor="text.tertiary">
          Reading
        </Typography>
        <Typography level="h3" sx={{ overflowWrap: 'anywhere' }} data-testid="bob-reading-site">
          {siteHost(run.url)}
        </Typography>
      </Stack>
      <Stack spacing={1}>
        <Stack direction="row" justifyContent="space-between" alignItems="baseline">
          <Typography level="body-sm" aria-live="polite" data-testid="bob-reading-progress">
            {total > 0 ? `${done} of ${total} readers done` : 'The readers are starting'}
          </Typography>
          {elapsed !== null && (
            <Typography level="body-xs" textColor="text.tertiary" data-testid="bob-reading-elapsed">
              {formatElapsed(elapsed)}
            </Typography>
          )}
        </Stack>
        <LinearProgress
          determinate={total > 0}
          value={total > 0 ? (done / total) * 100 : undefined}
          aria-label="Reading progress"
        />
      </Stack>
      {stopped && (
        <Alert
          color="warning"
          variant="soft"
          data-testid="bob-reading-stopped"
          endDecorator={
            <Button size="sm" variant="soft" color="warning" onClick={onRetry} data-testid="bob-reading-retry-btn">
              Check again
            </Button>
          }
        >
          {STOP_LINES[stopped.reason] ?? stopped.error ?? 'Bob stopped following this read.'}
        </Alert>
      )}
    </Stack>
  );
}

function BobRunView({
  api,
  runId,
  onStartOver,
  onSettled,
}: {
  api: BobApi;
  runId: string;
  onStartOver: () => void;
  onSettled?: (run: BobRun) => void;
}) {
  const { run, error, stopped, retry } = useBobRun(api, runId);
  useEffect(() => {
    if (run && run.status !== 'reading') onSettled?.(run);
  }, [run, onSettled]);
  const startOver = (
    <Button size="sm" variant="outlined" color="neutral" onClick={onStartOver} data-testid="bob-start-over-btn">
      Read another site
    </Button>
  );
  if (error) {
    return (
      <CenteredState
        title="Could not open this read"
        body={error}
        action={
          <>
            <Button size="sm" variant="outlined" color="neutral" onClick={retry} data-testid="bob-run-retry-btn">
              Try again
            </Button>
            {startOver}
          </>
        }
        testId="bob-run-error"
      />
    );
  }
  if (!run) {
    return (
      <Stack alignItems="center" spacing={1} sx={{ mt: 12 }} data-testid="bob-run-loading">
        <CircularProgress size="sm" />
        <Typography level="body-sm" textColor="text.tertiary">
          Opening your read
        </Typography>
      </Stack>
    );
  }
  if (run.status === 'ok') {
    return (
      <Stack sx={{ height: '100%', minHeight: 0, mx: -3, my: -2.5 }}>
        <Stack direction="row" alignItems="center" spacing={1} sx={{ px: 3, pt: 2.5 }}>
          <Typography level="title-md" sx={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
            {siteHost(run.url)}
          </Typography>
          {startOver}
        </Stack>
        <BobReport runId={run.runId} api={api} reportMarkdown={run.reportMarkdown} />
      </Stack>
    );
  }
  if (run.status === 'failed') {
    const guide = run.errorGuide && /^https?:\/\//.test(run.errorGuide.href) ? run.errorGuide : null;
    return (
      <CenteredState
        title={`Bob could not read ${siteHost(run.url)}`}
        body={
          <>
            {run.error ?? 'The read failed.'}
            {guide && (
              <>
                {' '}
                <ExternalLink href={guide.href} testId="bob-run-failed-guide">
                  {guide.label}
                </ExternalLink>
              </>
            )}
          </>
        }
        action={startOver}
        testId="bob-run-failed"
      />
    );
  }
  return <BobReadingProgress run={run} stopped={stopped} onRetry={retry} />;
}

function BobPlaceBody({ api, accountKey }: { api: BobApi; accountKey: string }) {
  const [runId, setRunId] = useState<string | null>(() => readOpenRun(accountKey));
  const openRun = useRef(runId);
  const [started, setStarted] = useState<BobStartedRun | null>(null);
  const [settledRun, setSettledRun] = useState<BobRun | null>(null);
  const open = useCallback(
    (next: string | null) => {
      openRun.current = next;
      writeOpenRun(accountKey, next);
      setRunId(next);
    },
    [accountKey]
  );
  const onStarted = useCallback(
    (next: string, url: string) => {
      setSettledRun(null);
      setStarted({ runId: next, url, createdAt: new Date().toISOString() });
      open(next);
    },
    [open]
  );
  const onDeleted = useCallback(
    (runIds: string[]) => {
      if (openRun.current && runIds.includes(openRun.current)) open(null);
    },
    [open]
  );
  return (
    <Stack
      direction="row"
      sx={{ flex: 1, minWidth: 0, minHeight: 0, bgcolor: 'background.surface' }}
      data-testid="bob-place"
    >
      <BobSidebar
        api={api}
        openRunId={runId}
        started={started}
        settledRun={settledRun}
        onOpen={row => open(row.runId)}
        onDeleted={onDeleted}
      />
      <Box sx={{ flex: 1, minHeight: 0, overflowY: 'auto', px: 3, py: 2.5, ...thinScrollbarSx }}>
        {runId ? (
          <BobRunView
            key={runId}
            api={api}
            runId={runId}
            onStartOver={() => open(null)}
            onSettled={runId === started?.runId ? setSettledRun : undefined}
          />
        ) : (
          <BobStart api={api} onStarted={onStarted} />
        )}
      </Box>
    </Stack>
  );
}

/**
 * The Bob place: start a read of a site, then watch it until the report is ready. The open run is
 * remembered per account, so leaving mid-read and coming back picks it up again; a new account
 * starts on its own state.
 */
export function BobMain({ api, accountKey }: { api: BobApi; accountKey: string }) {
  return <BobPlaceBody key={accountKey} api={api} accountKey={accountKey} />;
}
