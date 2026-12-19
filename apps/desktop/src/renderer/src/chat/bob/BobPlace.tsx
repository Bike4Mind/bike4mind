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
import Option from '@mui/joy/Option';
import Select from '@mui/joy/Select';
import Stack from '@mui/joy/Stack';
import Tab from '@mui/joy/Tab';
import TabList from '@mui/joy/TabList';
import TabPanel from '@mui/joy/TabPanel';
import Tabs from '@mui/joy/Tabs';
import Typography from '@mui/joy/Typography';
import type {
  BobApi,
  BobCompareStartRequest,
  BobFailure,
  BobHistoryRow,
  BobRun,
  BobStartRequest,
  BobSuggestion,
} from '@shared/bob';
import { useAccountSelection } from '../../credits/useAccountSelection';
import { BobPanels } from './BobPanels';
import { BobReaders } from './BobReaders';
import {
  BOB_PACKS,
  DEFAULT_PACK_ID,
  PANEL_READERS_MIN,
  findPack,
  isCustomPanelId,
  isCustomReaderId,
} from './bobCatalog';
import { useBobLists, type BobLists } from './useBobLists';
import { ExternalLink } from '../ExternalLink';
import { thinScrollbarSx } from '../layout';
import { BobComparePicker, BobCompareStart, BobCompareView, BobRunPair } from './BobCompare';
import { BobReport } from './BobReport';
import { BobSidebar, type BobStartedRun } from './BobSidebar';
import {
  readOpenRun,
  readPendingRunStart,
  startRememberedRun,
  writeOpenRun,
  type OpenRun,
  type OpenRunResult,
} from './runMemory';
import { formatElapsed, siteHost } from './siteHost';
import { quotaLine, useBobQuota } from './useBobQuota';
import { useBobRun, type BobRunStop } from './useBobRun';

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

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

function BobStart({
  api,
  lists,
  payer,
  onStarted,
  startRead,
  startComparison,
  submitting,
}: {
  api: BobApi;
  lists: BobLists;
  payer: { id: string; name: string } | null;
  onStarted: (run: OpenRun) => void;
  startRead: (request: BobStartRequest) => Promise<OpenRunResult>;
  startComparison: (request: BobCompareStartRequest) => Promise<OpenRunResult>;
  submitting: boolean;
}) {
  const [mode, setMode] = useState<'read' | 'compare'>('read');
  return (
    <Stack spacing={2.5} sx={{ maxWidth: '32rem', mx: 'auto', mt: 10, width: '100%' }}>
      <Tabs
        value={mode}
        onChange={(_event, value) => {
          if (!submitting && (value === 'read' || value === 'compare')) setMode(value);
        }}
        sx={{ bgcolor: 'transparent', gap: 2.5 }}
      >
        <TabList size="sm" disableUnderline>
          <Tab value="read" disabled={submitting && mode !== 'read'} data-testid="bob-mode-read-tab">
            Read a site
          </Tab>
          <Tab value="compare" disabled={submitting && mode !== 'compare'} data-testid="bob-mode-compare-tab">
            Compare two sites
          </Tab>
        </TabList>
        <TabPanel value="read" sx={{ p: 0 }}>
          <BobReadStart api={api} lists={lists} payer={payer} start={startRead} onStarted={onStarted} />
        </TabPanel>
        <TabPanel value="compare" sx={{ p: 0 }}>
          <Stack spacing={2.5}>
            <Stack spacing={0.5}>
              <Typography level="h3">Have Bob compare two sites</Typography>
              <Typography level="body-sm" textColor="text.tertiary">
                Bob reads your site and a competitor's side by side, then writes up where each one loses visitors.
              </Typography>
            </Stack>
            <BobCompareStart api={api} start={startComparison} onStarted={onStarted} />
          </Stack>
        </TabPanel>
      </Tabs>
    </Stack>
  );
}

const CLASSIFY_PAUSE_MS = 1500;

const looksLikeSite = (value: string) => /\S\.\S/.test(value);

type PanelChoice =
  | { packId: string; source: 'default' }
  | { packId: string; source: 'user'; payerId: string | null }
  | { packId: string; source: 'router'; routedFor: string };

const DEFAULT_CHOICE: PanelChoice = { packId: DEFAULT_PACK_ID, source: 'default' };

interface SuggestionFor {
  url: string;
  suggestion: BobSuggestion;
}

function BobReadStart({
  api,
  lists,
  payer,
  start,
  onStarted,
}: {
  api: BobApi;
  lists: BobLists;
  payer: { id: string; name: string } | null;
  start: (request: BobStartRequest) => Promise<OpenRunResult>;
  onStarted: (run: OpenRun) => void;
}) {
  const [url, setUrl] = useState('');
  const [starting, setStarting] = useState(false);
  const [failure, setFailure] = useState<BobFailure | null>(null);
  const [choice, setChoice] = useState<PanelChoice>(DEFAULT_CHOICE);
  const [offer, setOffer] = useState<SuggestionFor | null>(null);
  const asked = useRef<{ site: string } | null>(null);
  const latest = useRef(api);
  latest.current = api;
  const urlRef = useRef(url);
  const site = url.trim();
  const payerId = payer?.id ?? null;
  const customPanelId = isCustomPanelId(choice.packId) ? choice.packId : null;
  const customPanel =
    customPanelId && choice.source === 'user' && choice.payerId === payerId
      ? lists.panels?.find(panel => panel.id === customPanelId)
      : undefined;
  const selected =
    (customPanelId && !customPanel) || (choice.source === 'router' && choice.routedFor !== site)
      ? DEFAULT_CHOICE
      : choice;
  const choiceRef = useRef(selected);
  choiceRef.current = selected;
  const currentOffer = offer?.url === site ? offer : null;
  const customReaders = !!customPanel?.readers.some(isCustomReaderId);
  const shortPanel = customPanel && customPanel.readers.length < PANEL_READERS_MIN ? customPanel : undefined;
  const { quota, quotaError } = useBobQuota(api, payer?.id, customReaders);

  const choose = useCallback((next: PanelChoice) => {
    choiceRef.current = next;
    setChoice(next);
  }, []);

  // Drop a custom choice after deleting it or leaving the account where it was selected.
  useEffect(() => {
    if (customPanelId && !customPanel) choose(DEFAULT_CHOICE);
  }, [choose, customPanelId, customPanel]);

  const suggest = useCallback(
    (raw: string) => {
      const requestedSite = raw.trim();
      if (
        requestedSite !== urlRef.current.trim() ||
        !looksLikeSite(requestedSite) ||
        asked.current?.site === requestedSite
      )
        return;
      const request = { site: requestedSite };
      asked.current = request;
      latest.current.classify({ url: requestedSite }).then(
        result => {
          if (asked.current !== request || !result.ok || !result.suggestion) return;
          const { suggestion } = result;
          if (suggestion.archetype === 'unknown' || !findPack(suggestion.suggestedPackId)) return;
          if (choiceRef.current.source === 'user') return;
          if (suggestion.confidence === 'high') {
            choose({ packId: suggestion.suggestedPackId, source: 'router', routedFor: requestedSite });
            setOffer(null);
          } else if (suggestion.suggestedPackId !== choiceRef.current.packId) {
            setOffer({ url: requestedSite, suggestion });
          }
        },
        () => {}
      );
    },
    [choose]
  );

  useEffect(() => {
    if (!looksLikeSite(url)) return;
    const timer = setTimeout(() => suggest(url), CLASSIFY_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [url, suggest]);

  const pick = (packId: string) => {
    choose({ packId, source: 'user', payerId });
    setOffer(null);
  };

  const changeUrl = (nextUrl: string) => {
    if (nextUrl.trim() !== urlRef.current.trim()) {
      asked.current = null;
      setOffer(null);
      if (choiceRef.current.source === 'router') choose(DEFAULT_CHOICE);
    }
    urlRef.current = nextUrl;
    setUrl(nextUrl);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = urlRef.current.trim();
    if (!trimmed || starting) return;
    setStarting(true);
    setFailure(null);
    const { packId, source } = choiceRef.current;
    let result: OpenRunResult;
    try {
      result = await start({ url: trimmed, packId, packSource: source });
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

  const urlError = failure?.field === 'url' ? failure.error : null;
  const formError = failure && !urlError ? failure : null;

  return (
    <Stack spacing={2.5} sx={{ width: '100%' }} data-testid="bob-start">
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
                changeUrl(event.target.value);
                if (urlError) setFailure(null);
              }}
              onBlur={() => suggest(urlRef.current)}
              slotProps={{ input: { 'data-testid': 'bob-url-input', 'aria-label': 'Website' } }}
            />
            {urlError && <FormHelperText data-testid="bob-url-error">{urlError}</FormHelperText>}
          </FormControl>
          <FormControl>
            <FormLabel>Panel</FormLabel>
            <Select
              value={selected.packId}
              disabled={starting}
              onChange={(_event, value) => value && pick(value)}
              data-testid="bob-panel-select"
              slotProps={{ listbox: { sx: { maxHeight: '20rem' } } }}
            >
              {BOB_PACKS.map(pack => (
                <Option key={pack.id} value={pack.id} data-testid={`bob-panel-option-${pack.id}`}>
                  {pack.label}
                </Option>
              ))}
              {(lists.panels ?? []).map(panel => (
                <Option key={panel.id} value={panel.id} data-testid={`bob-panel-option-${panel.id}`}>
                  {`Yours: ${panel.name}`}
                </Option>
              ))}
            </Select>
            {selected.source === 'router' && (
              <FormHelperText data-testid="bob-panel-suggested">Bob suggested this panel for the site.</FormHelperText>
            )}
            {shortPanel && (
              <FormHelperText data-testid="bob-panel-short">
                {`${shortPanel.name} has ${shortPanel.readers.length} readers. A read takes at least ${PANEL_READERS_MIN}; edit it on the Panels page.`}
              </FormHelperText>
            )}
            {currentOffer && (
              <FormHelperText data-testid="bob-panel-offer">
                {`Bob thinks the ${findPack(currentOffer.suggestion.suggestedPackId)?.label ?? 'another panel'} may suit this site.`}
                <Button
                  size="sm"
                  variant="plain"
                  disabled={starting}
                  onClick={() => {
                    if (currentOffer.url !== urlRef.current.trim()) return;
                    choose({
                      packId: currentOffer.suggestion.suggestedPackId,
                      source: 'router',
                      routedFor: currentOffer.url,
                    });
                    setOffer(null);
                  }}
                  data-testid="bob-panel-offer-btn"
                >
                  Switch
                </Button>
              </FormHelperText>
            )}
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
  onCompareWith,
  onSettled,
}: {
  api: BobApi;
  runId: string;
  onStartOver: () => void;
  onCompareWith: (otherRunId: string) => void;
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
        <Box sx={{ px: 3, pt: 1, maxHeight: '40vh', overflowY: 'auto' }}>
          <BobComparePicker api={api} runId={run.runId} onPick={candidate => onCompareWith(candidate.runId)} />
        </Box>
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

type BobView = 'read' | 'panels' | 'readers';

const tabPanelSx = { minHeight: 0, overflowY: 'auto', px: 3, py: 2.5, ...thinScrollbarSx };

const COMPARE_PREFIX = 'compare:';

function BobPlaceBody({ api, accountKey }: { api: BobApi; accountKey: string }) {
  const { selection } = useAccountSelection();
  const payer = selection?.selected ?? null;
  const lists = useBobLists(api, payer?.id ?? null);
  const [view, setView] = useState<BobView>('read');
  const [openId, setOpenId] = useState<string | null>(() => readOpenRun(accountKey));
  const [pairWith, setPairWith] = useState<string | null>(null);
  const [pendingAtMount, setPendingAtMount] = useState(() => readPendingRunStart(accountKey));
  const [startError, setStartError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const openRun = useRef(openId);
  const [started, setStarted] = useState<BobStartedRun | null>(null);
  const [settledRun, setSettledRun] = useState<BobRun | null>(null);
  const open = useCallback(
    (next: string | null) => {
      openRun.current = next;
      writeOpenRun(accountKey, next);
      setOpenId(next);
      setPairWith(null);
    },
    [accountKey]
  );
  const onStarted = useCallback(
    ({ openId, url }: OpenRun) => {
      if (url) {
        setSettledRun(null);
        setStarted({ runId: openId, url, createdAt: new Date().toISOString() });
      }
      open(openId);
    },
    [open]
  );
  const onDeleted = useCallback(
    (row: BobHistoryRow) => {
      const runIds = row.kind === 'run' ? [row.runId] : [row.youRunId, row.themRunId];
      const current = openRun.current;
      if (
        current &&
        (runIds.includes(current) || (row.kind === 'comparison' && current === `${COMPARE_PREFIX}${row.comparisonId}`))
      ) {
        open(null);
      } else {
        setPairWith(paired => (paired && runIds.includes(paired) ? null : paired));
      }
    },
    [open]
  );
  useEffect(() => {
    if (!pendingAtMount) return;
    let live = true;
    void (async () => {
      try {
        const result = await pendingAtMount;
        if (!live) return;
        if (result.ok) onStarted(result);
        else setStartError(result.error);
      } catch (error) {
        if (live) setStartError(messageOf(error));
      } finally {
        if (live) setPendingAtMount(undefined);
      }
    })();
    return () => {
      live = false;
    };
  }, [onStarted, pendingAtMount]);
  const submit = async (start: () => Promise<OpenRunResult>) => {
    setStartError(null);
    setSubmitting(true);
    try {
      return await startRememberedRun(accountKey, start);
    } finally {
      setSubmitting(!!readPendingRunStart(accountKey));
    }
  };
  const comparisonId = openId?.startsWith(COMPARE_PREFIX) ? openId.slice(COMPARE_PREFIX.length) : null;
  const runId = openId && !comparisonId ? openId : null;
  const navigationDisabled = submitting || !!pendingAtMount;
  let body: ReactNode;
  if (pendingAtMount) {
    body = (
      <Stack alignItems="center" spacing={1} sx={{ mt: 12 }} data-testid="bob-pending-start" role="status">
        <CircularProgress size="sm" />
        <Typography level="body-sm" textColor="text.tertiary">
          Bob is starting your request
        </Typography>
      </Stack>
    );
  } else if (comparisonId) {
    body = <BobCompareView key={comparisonId} api={api} comparisonId={comparisonId} onStartOver={() => open(null)} />;
  } else if (runId && pairWith) {
    body = <BobRunPair api={api} runId={runId} otherRunId={pairWith} onBack={() => setPairWith(null)} />;
  } else if (runId) {
    body = (
      <BobRunView
        key={runId}
        api={api}
        runId={runId}
        onStartOver={() => open(null)}
        onCompareWith={setPairWith}
        onSettled={runId === started?.runId ? setSettledRun : undefined}
      />
    );
  } else {
    body = (
      <Stack spacing={2}>
        {startError && (
          <Alert color="danger" variant="soft">
            {startError}
          </Alert>
        )}
        <BobStart
          api={api}
          lists={lists}
          payer={payer}
          onStarted={onStarted}
          submitting={submitting}
          startRead={request =>
            submit(async () => {
              const result = await api.start(request);
              return result.ok ? { ok: true, openId: result.runId, url: request.url } : result;
            })
          }
          startComparison={request =>
            submit(async () => {
              const result = await api.compareStart(request);
              return result.ok ? { ok: true, openId: `${COMPARE_PREFIX}${result.comparisonId}` } : result;
            })
          }
        />
      </Stack>
    );
  }
  return (
    <Stack
      direction="row"
      sx={{ flex: 1, minWidth: 0, minHeight: 0, bgcolor: 'background.surface' }}
      data-testid="bob-place"
    >
      <BobSidebar
        api={api}
        openRunId={runId}
        openComparisonId={comparisonId}
        started={started}
        settledRun={settledRun}
        navigationDisabled={navigationDisabled}
        onOpen={row => {
          open(row.kind === 'run' ? row.runId : `${COMPARE_PREFIX}${row.comparisonId}`);
          setView('read');
        }}
        onDeleted={onDeleted}
      />
      <Tabs
        value={view}
        onChange={(_event, value) => {
          if (!navigationDisabled && (value === 'read' || value === 'panels' || value === 'readers')) {
            setView(value);
          }
        }}
        sx={{ flex: 1, minWidth: 0, minHeight: 0, bgcolor: 'transparent' }}
      >
        <TabList size="sm" disableUnderline sx={{ px: 3, pt: 1.5 }}>
          <Tab value="read" data-testid="bob-tab-read">
            Runs
          </Tab>
          <Tab value="panels" disabled={navigationDisabled} data-testid="bob-tab-panels">
            Panels
          </Tab>
          <Tab value="readers" disabled={navigationDisabled} data-testid="bob-tab-readers">
            Readers
          </Tab>
        </TabList>
        <TabPanel value="read" keepMounted sx={tabPanelSx}>
          {body}
        </TabPanel>
        <TabPanel value="panels" sx={tabPanelSx}>
          <Box sx={{ maxWidth: '40rem', mx: 'auto' }}>
            <BobPanels key={payer?.id} api={api} lists={lists} />
          </Box>
        </TabPanel>
        <TabPanel value="readers" sx={tabPanelSx}>
          <Box sx={{ maxWidth: '40rem', mx: 'auto' }}>
            <BobReaders key={payer?.id} api={api} lists={lists} />
          </Box>
        </TabPanel>
      </Tabs>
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
