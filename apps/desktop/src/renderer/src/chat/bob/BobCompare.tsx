import { useEffect, useRef, useState, type FormEvent } from 'react';
import Alert from '@mui/joy/Alert';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Chip from '@mui/joy/Chip';
import CircularProgress from '@mui/joy/CircularProgress';
import FormControl from '@mui/joy/FormControl';
import FormHelperText from '@mui/joy/FormHelperText';
import FormLabel from '@mui/joy/FormLabel';
import Input from '@mui/joy/Input';
import LinearProgress from '@mui/joy/LinearProgress';
import List from '@mui/joy/List';
import ListItem from '@mui/joy/ListItem';
import ListItemButton from '@mui/joy/ListItemButton';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import {
  bobComparisonAwaitsWriteUp,
  type BobApi,
  type BobCompareCandidate,
  type BobCompareStartRequest,
  type BobComparison,
  type BobFailure,
  type BobRun,
} from '@shared/bob';
import { useAccountSelection } from '../../credits/useAccountSelection';
import { ReplyMarkdown } from '../markdown/ReplyMarkdown';
import { BobLoading } from './BobFrame';
import { BobShareMenu } from './BobShareMenu';
import { BobSignedInBadge } from './BobSignedInBadge';
import { BOB_RADIUS, BOB_TYPE, BOB_WIDTH, bobSecondaryButtonSx } from './bobStyles';
import type { OpenRun, OpenRunResult } from './runMemory';
import { siteHost } from './siteHost';
import { quotaLine, useBobQuota } from './useBobQuota';
import { useBobComparison } from './useBobComparison';
import type { BobRunStop } from './useBobRun';

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

const STOP_LINES: Partial<Record<BobRunStop['reason'], string>> = {
  'timed-out': 'Bob is taking longer than usual. The reads go on; check again in a moment.',
  'signed-out': 'You are signed out. Sign in again to keep watching this comparison.',
  'account-switched': 'The account changed while this comparison was open.',
  unavailable: 'Bob is not available on this server right now.',
};

type Side = 'you' | 'them';

export function BobCompareStart({
  api,
  start,
  onStarted,
}: {
  api: BobApi;
  start: (request: BobCompareStartRequest) => Promise<OpenRunResult>;
  onStarted: (run: OpenRun) => void;
}) {
  const { selection } = useAccountSelection();
  const payer = selection?.selected ?? null;
  const { quota, quotaError } = useBobQuota(api, payer?.id);
  const [urls, setUrls] = useState<Record<Side, string>>({ you: '', them: '' });
  const [starting, setStarting] = useState(false);
  const [failure, setFailure] = useState<BobFailure | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const you = urls.you.trim();
    const them = urls.them.trim();
    if (!you || !them || starting) return;
    setStarting(true);
    setFailure(null);
    let result: OpenRunResult;
    try {
      result = await start({ you, them });
    } catch (error) {
      result = { ok: false, kind: 'failed', error: messageOf(error) };
    }
    if (result.ok) {
      onStarted(result);
      return;
    }
    setFailure(result);
    setStarting(false);
  };

  const fieldError = (side: Side) => (failure?.field === side ? failure.error : null);
  const formError = failure && failure.field !== 'you' && failure.field !== 'them' ? failure : null;

  const field = (side: Side, label: string, placeholder: string) => (
    <FormControl error={!!fieldError(side)}>
      <FormLabel>{label}</FormLabel>
      <Input
        value={urls[side]}
        placeholder={placeholder}
        disabled={starting}
        onChange={event => {
          const value = event.target.value;
          setUrls(current => ({ ...current, [side]: value }));
          if (fieldError(side)) setFailure(null);
        }}
        slotProps={{ input: { 'data-testid': `bob-compare-${side}-input`, 'aria-label': label } }}
      />
      {fieldError(side) && (
        <FormHelperText data-testid={`bob-compare-${side}-error`}>{fieldError(side)}</FormHelperText>
      )}
    </FormControl>
  );

  return (
    <Stack spacing={1.5} data-testid="bob-compare-start">
      <form onSubmit={event => void submit(event)} noValidate>
        <Stack spacing={1.5}>
          {field('you', 'Your site', 'acme.io')}
          {field('them', "Competitor's site", 'rival.io')}
          <Stack direction="row" spacing={1.5} alignItems="center">
            <Button
              type="submit"
              loading={starting}
              disabled={!urls.you.trim() || !urls.them.trim()}
              data-testid="bob-compare-start-btn"
            >
              Compare sites
            </Button>
            <Stack sx={{ minWidth: 0 }}>
              {payer && (
                <Typography level="body-xs" textColor="text.secondary" noWrap data-testid="bob-compare-billing">
                  {`Billed to ${payer.name}. Up to two reads are billed.`}
                </Typography>
              )}
              {quota && (
                <Typography level="body-xs" textColor="text.tertiary" data-testid="bob-compare-quota">
                  {`${quotaLine(quota)} A comparison uses two.`}
                  {quota.lowCredits ? ' Your credits may not cover both reads.' : ''}
                </Typography>
              )}
              {!quota && quotaError && (
                <Typography level="body-xs" textColor="text.tertiary" data-testid="bob-compare-quota-error">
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
          data-testid={formError.kind === 'refused' ? 'bob-compare-refusal' : 'bob-compare-error'}
        >
          {formError.error}
        </Alert>
      )}
    </Stack>
  );
}

function sideStatus(run: BobRun | null): string {
  if (!run) return 'not started';
  if (run.status === 'ok') return 'report ready';
  if (run.status === 'failed') return run.error ?? 'the reader panel could not finish';
  const total = run.progress?.total ?? 0;
  return total > 0 ? `${run.progress?.done ?? 0} of ${total} readers done` : 'the readers are starting';
}

function CompareSide({ side, run }: { side: Side; run: BobRun | null }) {
  const done = run?.progress?.done ?? 0;
  const total = run?.progress?.total ?? 0;
  const reading = !run || run.status === 'reading';
  return (
    <Stack spacing={0.75} sx={{ flex: 1, minWidth: 0 }} data-testid={`bob-compare-side-${side}`}>
      <Typography level="body-xs" sx={BOB_TYPE.label}>
        {side === 'you' ? 'You' : 'Them'}
      </Typography>
      <Typography level="title-md" sx={{ overflowWrap: 'anywhere' }}>
        {run ? siteHost(run.url) : '-'}
      </Typography>
      {run?.signedIn === true && (
        <Box>
          <BobSignedInBadge testId={`bob-compare-side-${side}-signed-in`} />
        </Box>
      )}
      <Typography
        level="body-sm"
        color={run?.status === 'failed' ? 'danger' : 'neutral'}
        aria-live="polite"
        data-testid={`bob-compare-side-${side}-status`}
      >
        {sideStatus(run)}
      </Typography>
      {reading && (
        <LinearProgress
          determinate={total > 0}
          value={total > 0 ? (done / total) * 100 : undefined}
          aria-label={side === 'you' ? 'Your site progress' : 'Their site progress'}
        />
      )}
    </Stack>
  );
}

function SideReport({ side, run }: { side: Side; run: BobRun | null }) {
  if (!run || run.status !== 'ok') return null;
  return (
    <Stack spacing={1} sx={{ flex: 1, minWidth: 0 }} data-testid={`bob-compare-report-${side}`}>
      <Typography
        level="title-sm"
        sx={BOB_TYPE.label}
      >{`${side === 'you' ? 'You' : 'Them'}: ${siteHost(run.url)}`}</Typography>
      {run.reportMarkdown ? (
        <Box sx={{ fontSize: 'sm', wordBreak: 'break-word' }}>
          <ReplyMarkdown text={run.reportMarkdown} />
        </Box>
      ) : (
        <Typography level="body-sm" textColor="text.tertiary">
          This report has no text to show.
        </Typography>
      )}
    </Stack>
  );
}

function comparisonTitle(comparison: BobComparison): string {
  const you = comparison.you ? siteHost(comparison.you.url) : 'your site';
  const them = comparison.them ? siteHost(comparison.them.url) : 'their site';
  return `${you} vs ${them}`;
}

function CompareResult({ comparison, settled }: { comparison: BobComparison; settled: boolean }) {
  const writeUpPending = bobComparisonAwaitsWriteUp(comparison);
  return (
    <Stack spacing={2} data-testid="bob-compare-result">
      {comparison.status === 'failed' && (
        <Alert color="danger" variant="soft" data-testid="bob-compare-failed">
          Bob could not read either site, so there is nothing to compare.
        </Alert>
      )}
      {comparison.summaryMarkdown ? (
        <Box sx={{ fontSize: 'sm', wordBreak: 'break-word' }} data-testid="bob-compare-summary">
          <ReplyMarkdown text={comparison.summaryMarkdown} />
        </Box>
      ) : (
        comparison.status === 'ok' && (
          <Typography level="body-sm" textColor="text.tertiary" data-testid="bob-compare-writeup-note">
            {writeUpPending && !settled
              ? "Bob's write-up of the two sites is still coming. Both sites' reads are below."
              : "Bob's write-up of the two sites did not finish. Both sites' reads are below."}
          </Typography>
        )
      )}
      <Stack direction={{ xs: 'column', md: 'row' }} spacing={3} alignItems="flex-start">
        <SideReport side="you" run={comparison.you} />
        <SideReport side="them" run={comparison.them} />
      </Stack>
    </Stack>
  );
}

/** A comparison: both sides' progress while they read, then the write-up and each side's report. */
export function BobCompareView({
  api,
  comparisonId,
  onStartOver,
}: {
  api: BobApi;
  comparisonId: string;
  onStartOver: () => void;
}) {
  const { comparison, error, stopped, settled, retry } = useBobComparison(api, comparisonId);
  const startOver = (
    <Button
      size="sm"
      variant="outlined"
      color="neutral"
      onClick={onStartOver}
      sx={bobSecondaryButtonSx}
      data-testid="bob-compare-start-over-btn"
    >
      Start another
    </Button>
  );
  if (error) {
    return (
      <Stack
        spacing={1}
        sx={{ maxWidth: '28rem', mx: 'auto', mt: 12, alignItems: 'center', textAlign: 'center' }}
        data-testid="bob-compare-open-error"
      >
        <Typography level="title-md">Could not open this comparison</Typography>
        <Typography level="body-sm" textColor="text.tertiary" sx={{ overflowWrap: 'anywhere' }}>
          {error}
        </Typography>
        <Stack direction="row" spacing={1}>
          <Button size="sm" variant="outlined" color="neutral" onClick={retry} data-testid="bob-compare-retry-btn">
            Try again
          </Button>
          {startOver}
        </Stack>
      </Stack>
    );
  }
  if (!comparison) {
    return (
      <Stack alignItems="center" spacing={1} sx={{ mt: 12 }} data-testid="bob-compare-loading">
        <CircularProgress size="sm" />
        <Typography level="body-sm" textColor="text.tertiary">
          Opening your comparison
        </Typography>
      </Stack>
    );
  }
  const reading = comparison.status === 'reading';
  // The local watch can stop before Bob finishes the write-up.
  const canPrepareCopy =
    comparison.status === 'ok' &&
    comparison.you !== null &&
    comparison.them !== null &&
    comparison.you.status !== 'reading' &&
    comparison.them.status !== 'reading' &&
    comparison.you.signedIn !== true &&
    comparison.them.signedIn !== true &&
    !bobComparisonAwaitsWriteUp(comparison);
  return (
    <Stack
      spacing={2.5}
      sx={{ maxWidth: BOB_WIDTH.report, mx: 'auto', width: '100%', pt: 6 }}
      data-testid="bob-compare"
    >
      <Stack direction="row" alignItems="flex-start" spacing={1.5}>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography level="body-xs" sx={BOB_TYPE.label}>
            {reading ? 'Comparing' : 'Comparison'}
          </Typography>
          <Typography
            level="title-lg"
            sx={{ ...BOB_TYPE.reportTitle, fontWeight: 600, overflowWrap: 'anywhere' }}
            data-testid="bob-compare-title"
          >
            {comparisonTitle(comparison)}
          </Typography>
        </Box>
        <Stack direction="row" spacing={1.5} alignItems="flex-start">
          {canPrepareCopy && (
            <BobShareMenu publish={() => api.publishComparison(comparisonId)} testId="bob-compare-share" />
          )}
          {startOver}
        </Stack>
      </Stack>
      <Stack direction={{ xs: 'column', md: 'row' }} spacing={3} data-testid="bob-compare-sides">
        <CompareSide side="you" run={comparison.you} />
        <CompareSide side="them" run={comparison.them} />
      </Stack>
      {stopped && (
        <Alert
          color="warning"
          variant="soft"
          data-testid="bob-compare-stopped"
          endDecorator={
            <Button size="sm" variant="soft" color="warning" onClick={retry} data-testid="bob-compare-check-again-btn">
              Check again
            </Button>
          }
        >
          {STOP_LINES[stopped.reason] ?? stopped.error ?? 'Bob stopped following this comparison.'}
        </Alert>
      )}
      {!reading && <CompareResult comparison={comparison} settled={settled} />}
    </Stack>
  );
}

function candidateLabel(candidate: BobCompareCandidate): string {
  const when = Number.isNaN(Date.parse(candidate.createdAt)) ? '' : dateFormat.format(new Date(candidate.createdAt));
  const name = candidate.label || siteHost(candidate.url) + (candidate.panelName ? ` - ${candidate.panelName}` : '');
  return when ? `${name} \u00b7 ${when}` : name;
}

/** "Compare with another run" on a single report: lists the caller's other runs and hands back the pick. */
export function BobComparePicker({
  api,
  runId,
  onPick,
}: {
  api: Pick<BobApi, 'compareCandidates'>;
  runId: string;
  onPick: (candidate: BobCompareCandidate) => void;
}) {
  const [open, setOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [candidates, setCandidates] = useState<BobCompareCandidate[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(api);
  latest.current = api;

  useEffect(() => {
    if (!open) return;
    let live = true;
    setCandidates(null);
    setError(null);
    latest.current.compareCandidates(runId).then(
      result => {
        if (!live) return;
        if (result.ok) setCandidates(result.candidates.filter(candidate => candidate.runId !== runId));
        else setError(result.error);
      },
      (caught: unknown) => live && setError(messageOf(caught))
    );
    return () => {
      live = false;
    };
  }, [open, runId, attempt]);

  return (
    <Stack spacing={1}>
      <Box>
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          aria-expanded={open}
          onClick={() => setOpen(current => !current)}
          data-testid="bob-compare-with-btn"
        >
          Compare with another run
        </Button>
      </Box>
      {open && (
        <Stack spacing={1} data-testid="bob-compare-picker">
          <Typography level="title-sm">Compare this run with</Typography>
          {error ? (
            <Alert
              color="danger"
              variant="soft"
              data-testid="bob-compare-picker-error"
              endDecorator={
                <Button size="sm" variant="soft" color="danger" onClick={() => setAttempt(current => current + 1)}>
                  Try again
                </Button>
              }
            >
              {`Couldn't list your other runs: ${error}`}
            </Alert>
          ) : !candidates ? (
            <Typography level="body-sm" textColor="text.tertiary" data-testid="bob-compare-picker-loading">
              Finding your other runs
            </Typography>
          ) : candidates.length === 0 ? (
            <Typography level="body-sm" textColor="text.tertiary" data-testid="bob-compare-picker-empty">
              You have no other runs to compare with yet. Run Bob on this site again after a change, or on a
              competitor's site, and it will show up here.
            </Typography>
          ) : (
            <List size="sm" sx={{ '--ListItem-radius': BOB_RADIUS.md }}>
              {candidates.map(candidate => (
                <ListItem key={candidate.runId}>
                  <ListItemButton
                    disabled={candidate.noReport === true}
                    onClick={() => onPick(candidate)}
                    data-testid={`bob-compare-candidate-${candidate.runId}`}
                  >
                    <Typography level="body-sm" sx={{ flex: 1, minWidth: 0 }} noWrap>
                      {candidateLabel(candidate)}
                    </Typography>
                    {!candidate.panel && (
                      <Chip size="sm" variant="soft">
                        Machine read only
                      </Chip>
                    )}
                  </ListItemButton>
                </ListItem>
              ))}
            </List>
          )}
        </Stack>
      )}
    </Stack>
  );
}

function usePairRun(api: Pick<BobApi, 'read'>, runId: string) {
  const [state, setState] = useState<{ run?: BobRun; error?: string }>({});
  const latest = useRef(api);
  latest.current = api;
  useEffect(() => {
    let live = true;
    setState({});
    latest.current.read(runId).then(
      result => live && setState(result.ok ? { run: result.run } : { error: result.error }),
      (error: unknown) => live && setState({ error: messageOf(error) })
    );
    return () => {
      live = false;
    };
  }, [runId]);
  return state;
}

function PairColumn({ side, state }: { side: Side; state: { run?: BobRun; error?: string } }) {
  if (state.error) {
    return (
      <Alert color="danger" variant="soft" sx={{ flex: 1 }} data-testid={`bob-pair-${side}-error`}>
        {`Couldn't load that run: ${state.error}`}
      </Alert>
    );
  }
  if (!state.run) {
    return (
      <Box sx={{ flex: 1 }}>
        <BobLoading label="Loading this run" testId={`bob-pair-${side}-loading`} />
      </Box>
    );
  }
  return state.run.status === 'ok' ? (
    <SideReport side={side} run={state.run} />
  ) : (
    <Box sx={{ flex: 1 }}>
      <CompareSide side={side} run={state.run} />
    </Box>
  );
}

/** Two runs the user already has, side by side. Opening it starts nothing and costs nothing. */
export function BobRunPair({
  api,
  runId,
  otherRunId,
  onBack,
}: {
  api: Pick<BobApi, 'read'>;
  runId: string;
  otherRunId: string;
  onBack: () => void;
}) {
  const you = usePairRun(api, runId);
  const them = usePairRun(api, otherRunId);
  return (
    <Stack spacing={2.5} sx={{ maxWidth: BOB_WIDTH.report, mx: 'auto', width: '100%', pt: 6 }} data-testid="bob-pair">
      <Stack direction="row" alignItems="center" spacing={1}>
        <Typography
          level="title-lg"
          sx={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}
          data-testid="bob-pair-title"
        >
          {you.run && them.run ? `${siteHost(you.run.url)} vs ${siteHost(them.run.url)}` : 'Side by side'}
        </Typography>
        <Button size="sm" variant="outlined" color="neutral" onClick={onBack} data-testid="bob-pair-back-btn">
          Back to the report
        </Button>
      </Stack>
      <Stack direction={{ xs: 'column', md: 'row' }} spacing={3} alignItems="flex-start">
        <PairColumn side="you" state={you} />
        <PairColumn side="them" state={them} />
      </Stack>
    </Stack>
  );
}
