import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import Alert from '@mui/joy/Alert';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import FormControl from '@mui/joy/FormControl';
import FormHelperText from '@mui/joy/FormHelperText';
import FormLabel from '@mui/joy/FormLabel';
import Input from '@mui/joy/Input';
import LinearProgress from '@mui/joy/LinearProgress';
import Option from '@mui/joy/Option';
import Select from '@mui/joy/Select';
import Switch from '@mui/joy/Switch';
import Tab from '@mui/joy/Tab';
import TabList from '@mui/joy/TabList';
import TabPanel from '@mui/joy/TabPanel';
import Tabs from '@mui/joy/Tabs';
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
import { BobSignedInSites } from './BobSignedInSites';
import { isMac } from '../platform';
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
import { BobCenteredState, BobLoading, BobMark, BobPageHeader, BobScope, BobStage } from './BobFrame';
import { FailureAlert } from './bobForms';
import { BobReport } from './BobReport';
import {
  BOB_RADIUS,
  BOB_TYPE,
  BOB_WIDTH,
  bobCardSx,
  bobDockInputSx,
  bobDockSx,
  bobIconButtonSx,
  bobPrimaryButtonSx,
  bobProgressSx,
  bobSecondaryButtonSx,
  bobUnderlineTabsSx,
} from './bobStyles';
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

const smallInk = { ...BOB_TYPE.small, color: 'var(--bob-ink-2)' } as const;

const folderTabsSx = {
  p: 0,
  gap: 0.5,
  bgcolor: 'transparent',
  boxShadow: 'none',
  '& .MuiTab-root': {
    flex: 'none',
    py: 1,
    px: 2,
    fontSize: '0.875rem',
    fontWeight: 500,
    color: 'var(--bob-ink-2)',
    bgcolor: 'transparent',
    border: '1px solid transparent',
    borderBottom: 'none',
    borderRadius: `${BOB_RADIUS.lg} ${BOB_RADIUS.lg} 0 0`,
    '&:hover': { bgcolor: 'transparent', color: 'var(--bob-ink)' },
    '&[aria-selected="true"]': {
      bgcolor: 'var(--bob-panel)',
      borderColor: 'var(--bob-line)',
      color: 'var(--bob-ink)',
    },
    '&:focus-visible': { outline: '2px solid var(--bob-accent)', outlineOffset: '2px' },
  },
} as const;

const panelSelectSx = {
  minHeight: '2.125rem',
  borderRadius: BOB_RADIUS.button,
  bgcolor: 'var(--bob-panel)',
  color: 'var(--bob-ink)',
  boxShadow: 'inset 0 0 0 1px var(--bob-line)',
  '&:hover': { bgcolor: 'var(--bob-panel-2)' },
} as const;

function StartHero({ title, lede }: { title: string; lede: string }) {
  return (
    <Box>
      <Box component="h1" sx={{ ...BOB_TYPE.display, m: 0, maxWidth: '34.5rem', mb: 2.5 }}>
        <Box component="span" sx={{ mr: '0.27em' }}>
          <BobMark size="0.72em" />
        </Box>
        {title}
      </Box>
      <Box component="p" sx={{ ...BOB_TYPE.lede, m: 0, maxWidth: '40ch' }}>
        {lede}
      </Box>
    </Box>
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
    <BobStage centered>
      <Tabs
        value={mode}
        onChange={(_event, value) => {
          if (!submitting && (value === 'read' || value === 'compare')) setMode(value);
        }}
        sx={{ bgcolor: 'transparent', gap: 2, width: '100%', maxWidth: BOB_WIDTH.start }}
      >
        <TabList size="sm" disableUnderline sx={folderTabsSx}>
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
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <StartHero
              title="Have Bob compare two sites"
              lede="Bob reads your site and a competitor's side by side, then writes up where each one loses visitors."
            />
            <BobCompareStart api={api} start={startComparison} onStarted={onStarted} />
          </Box>
        </TabPanel>
      </Tabs>
    </BobStage>
  );
}

const CLASSIFY_PAUSE_MS = 1500;
const COVERAGE_PAUSE_MS = 400;

/** Whether Bob's imported cookies cover this site; always false off macOS, where nothing is imported. */
function useSignedInCoverage(api: BobApi, site: string, jarVersion: number): boolean {
  const [covered, setCovered] = useState<{ site: string; jarVersion: number; signedIn: boolean } | null>(null);
  useEffect(() => {
    setCovered(null);
    if (!isMac || !looksLikeSite(site)) return;
    let live = true;
    const timer = setTimeout(() => {
      api.cookies.usesImportedCookies({ url: site }).then(
        result => {
          if (live) setCovered({ site, jarVersion, signedIn: result.ok && result.signedIn });
        },
        () => {}
      );
    }, COVERAGE_PAUSE_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [api, site, jarVersion]);
  return isMac && covered?.site === site && covered.jarVersion === jarVersion && covered.signedIn;
}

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
  const [readSignedIn, setReadSignedIn] = useState(false);
  const [jarVersion, setJarVersion] = useState(0);
  const jarChanged = useCallback(() => {
    setReadSignedIn(false);
    setJarVersion(version => version + 1);
  }, []);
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
  const signedInCovered = useSignedInCoverage(api, site, jarVersion);
  const signedIn = signedInCovered && readSignedIn;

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
      setReadSignedIn(false);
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
      result = await start({ url: trimmed, packId, packSource: source, ...(signedIn ? { signedIn: true } : {}) });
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
    <Box sx={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 5 }} data-testid="bob-start">
      <StartHero
        title="Have Bob read a site"
        lede="A panel of readers goes through the site and reports where visitors get lost. A read takes a few minutes."
      />
      <form onSubmit={event => void submit(event)} noValidate>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, maxWidth: '34.5rem' }}>
          <Box sx={{ ...bobDockSx, mt: 3 }} data-invalid={urlError ? 'true' : undefined}>
            <Input
              variant="plain"
              value={url}
              placeholder="acme.io"
              autoFocus
              disabled={starting}
              onChange={event => {
                changeUrl(event.target.value);
                if (urlError) setFailure(null);
              }}
              onBlur={() => suggest(urlRef.current)}
              sx={bobDockInputSx}
              slotProps={{ input: { 'data-testid': 'bob-url-input', 'aria-label': 'Website' } }}
            />
            <Button
              type="submit"
              variant="plain"
              loading={starting}
              disabled={!url.trim()}
              sx={bobPrimaryButtonSx}
              data-testid="bob-start-btn"
            >
              Start reading
            </Button>
          </Box>
          {urlError && (
            <Box sx={{ ...BOB_TYPE.small, color: 'var(--bob-error)' }} role="alert" data-testid="bob-url-error">
              {urlError}
            </Box>
          )}
          {signedInCovered && (
            <Box
              component="label"
              sx={{ ...smallInk, display: 'flex', alignItems: 'center', gap: 1 }}
              data-testid="bob-signed-in-switch"
            >
              <Switch
                size="sm"
                checked={readSignedIn}
                disabled={starting}
                onChange={event => setReadSignedIn(event.target.checked)}
                slotProps={{ input: { 'data-testid': 'bob-signed-in-switch-input' } }}
              />
              Read signed in
            </Box>
          )}
          {starting && signedIn && (
            <Box sx={smallInk} aria-live="polite" data-testid="bob-capturing">
              Capturing pages...
            </Box>
          )}
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.25 }}>
            {payer && (
              <Box sx={smallInk} data-testid="bob-billing">
                {`Billed to ${payer.name}`}
              </Box>
            )}
            {quota && (
              <Box sx={smallInk} data-testid="bob-quota">
                {quotaLine(quota)}
                {quota.lowCredits ? ' Your credits may not cover a full read.' : ''}
              </Box>
            )}
            {!quota && quotaError && (
              <Box sx={smallInk} data-testid="bob-quota-error">
                {quotaError}
              </Box>
            )}
          </Box>
          <FormControl>
            <FormLabel sx={BOB_TYPE.label}>Panel</FormLabel>
            <Select
              variant="plain"
              value={selected.packId}
              disabled={starting}
              onChange={(_event, value) => value && pick(value)}
              data-testid="bob-panel-select"
              sx={panelSelectSx}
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
              <FormHelperText sx={smallInk} data-testid="bob-panel-suggested">
                Bob suggested this panel for the site.
              </FormHelperText>
            )}
            {shortPanel && (
              <FormHelperText sx={smallInk} data-testid="bob-panel-short">
                {`${shortPanel.name} has ${shortPanel.readers.length} readers. A read takes at least ${PANEL_READERS_MIN}; edit it on the Panels page.`}
              </FormHelperText>
            )}
            {currentOffer && (
              <FormHelperText sx={smallInk} data-testid="bob-panel-offer">
                {`Bob thinks the ${findPack(currentOffer.suggestion.suggestedPackId)?.label ?? 'another panel'} may suit this site.`}
                <Button
                  size="sm"
                  variant="plain"
                  sx={{ color: 'var(--bob-accent)', fontWeight: 600 }}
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
          <BobSignedInSites cookies={api.cookies} onChange={jarChanged} />
        </Box>
      </form>
      <FailureAlert
        failure={formError}
        fields={[]}
        testId={formError?.kind === 'refused' ? 'bob-start-refusal' : 'bob-start-error'}
      />
    </Box>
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
    <BobStage centered>
      <Box sx={{ width: '100%', maxWidth: BOB_WIDTH.start }} data-testid="bob-reading">
        <Box component="h1" sx={{ ...BOB_TYPE.displayReading, m: 0, mb: 4 }}>
          Bob is reading
        </Box>
        <Box sx={BOB_TYPE.label}>Site</Box>
        <Box sx={{ ...BOB_TYPE.siteName, overflowWrap: 'anywhere' }} data-testid="bob-reading-site">
          {siteHost(run.url)}
        </Box>
        <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 3, mt: 4 }}>
          <Box>
            <Box sx={BOB_TYPE.label}>Progress</Box>
            <Box
              sx={{ ...BOB_TYPE.stat, color: 'var(--bob-live)' }}
              aria-live="polite"
              data-testid="bob-reading-progress"
            >
              {total > 0 ? `${done} of ${total} readers done` : 'The readers are starting'}
            </Box>
          </Box>
          {elapsed !== null && (
            <Box>
              <Box sx={BOB_TYPE.label}>Elapsed</Box>
              <Box sx={BOB_TYPE.stat} data-testid="bob-reading-elapsed">
                {formatElapsed(elapsed)}
              </Box>
            </Box>
          )}
        </Box>
        <LinearProgress
          determinate={total > 0}
          value={total > 0 ? (done / total) * 100 : undefined}
          aria-label="Reading progress"
          sx={{ ...bobProgressSx, mt: 4 }}
        />
        {stopped && (
          <Alert
            variant="plain"
            data-testid="bob-reading-stopped"
            sx={{
              ...BOB_TYPE.body,
              mt: 3,
              color: 'var(--bob-ink)',
              bgcolor: 'var(--bob-panel)',
              backgroundImage:
                'linear-gradient(color-mix(in srgb, var(--bob-warn) 14%, transparent), color-mix(in srgb, var(--bob-warn) 14%, transparent))',
              border: '1px solid color-mix(in srgb, var(--bob-warn) 45%, transparent)',
              borderRadius: BOB_RADIUS.lg,
            }}
            endDecorator={
              <Button
                size="sm"
                variant="plain"
                onClick={onRetry}
                sx={bobSecondaryButtonSx}
                data-testid="bob-reading-retry-btn"
              >
                Check again
              </Button>
            }
          >
            {STOP_LINES[stopped.reason] ?? stopped.error ?? 'Bob stopped following this read.'}
          </Alert>
        )}
      </Box>
    </BobStage>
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
  const [actionsEl, setActionsEl] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (run && run.status !== 'reading') onSettled?.(run);
  }, [run, onSettled]);
  const startOver = (
    <Button variant="plain" onClick={onStartOver} sx={bobSecondaryButtonSx} data-testid="bob-start-over-btn">
      Read another site
    </Button>
  );
  if (error) {
    return (
      <BobStage centered>
        <BobCenteredState
          title="Could not open this read"
          body={error}
          actions={
            <>
              <Button variant="plain" onClick={retry} sx={bobPrimaryButtonSx} data-testid="bob-run-retry-btn">
                Try again
              </Button>
              {startOver}
            </>
          }
          testId="bob-run-error"
        />
      </BobStage>
    );
  }
  if (!run) {
    return (
      <BobStage centered>
        <BobLoading label="Opening your read" testId="bob-run-loading" />
      </BobStage>
    );
  }
  if (run.status === 'ok') {
    return (
      <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
        <BobPageHeader
          start={
            <Button
              variant="plain"
              onClick={onStartOver}
              aria-label="Read another site"
              sx={bobIconButtonSx}
              data-testid="bob-start-over-btn"
            >
              {'\u2190'}
            </Button>
          }
          title={siteHost(run.url)}
          endRef={setActionsEl}
        />
        <BobReport
          runId={run.runId}
          api={api}
          reportMarkdown={run.reportMarkdown}
          signedIn={run.signedIn}
          actionsTarget={actionsEl}
          comparePicker={
            <Box sx={{ ...bobCardSx, mt: 6, maxHeight: '40vh', overflowY: 'auto', ...thinScrollbarSx }}>
              <BobComparePicker api={api} runId={run.runId} onPick={candidate => onCompareWith(candidate.runId)} />
            </Box>
          }
        />
      </Box>
    );
  }
  if (run.status === 'failed') {
    const guide = run.errorGuide && /^https?:\/\//.test(run.errorGuide.href) ? run.errorGuide : null;
    return (
      <BobStage centered>
        <BobCenteredState
          title={`Bob could not read ${siteHost(run.url)}`}
          body={run.error ?? 'The read failed.'}
          actions={
            <>
              {startOver}
              {guide && (
                <Box
                  sx={{
                    ...bobSecondaryButtonSx,
                    display: 'inline-flex',
                    alignItems: 'center',
                    '& a': { color: 'inherit', textDecoration: 'none' },
                  }}
                >
                  <ExternalLink href={guide.href} testId="bob-run-failed-guide">
                    {guide.label}
                  </ExternalLink>
                </Box>
              )}
            </>
          }
          testId="bob-run-failed"
        />
      </BobStage>
    );
  }
  return <BobReadingProgress run={run} stopped={stopped} onRetry={retry} />;
}

type BobView = 'read' | 'panels' | 'readers';

const tabPanelSx = { minHeight: 0, overflowY: 'auto', p: 0, ...thinScrollbarSx };

const pageColumnSx = { maxWidth: BOB_WIDTH.page, mx: 'auto', px: 3, py: 5 };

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
      <BobStage centered>
        <BobLoading label="Bob is starting your request" testId="bob-pending-start" />
      </BobStage>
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
      <Box>
        {startError && (
          <Box sx={{ px: 3, pt: 2 }}>
            <FailureAlert
              failure={{ ok: false, kind: 'failed', error: startError }}
              fields={[]}
              testId="bob-start-error-alert"
            />
          </Box>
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
      </Box>
    );
  }
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: 0 }} data-testid="bob-place">
      <BobScope>
        <Box sx={{ display: 'flex', flex: 1, minWidth: 0, minHeight: 0 }}>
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
            <TabList size="sm" disableUnderline sx={{ ...bobUnderlineTabsSx, px: 3, pt: 1.5 }}>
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
              <Box sx={pageColumnSx}>
                <BobPanels key={payer?.id} api={api} lists={lists} />
              </Box>
            </TabPanel>
            <TabPanel value="readers" sx={tabPanelSx}>
              <Box sx={pageColumnSx}>
                <BobReaders key={payer?.id} api={api} lists={lists} />
              </Box>
            </TabPanel>
          </Tabs>
        </Box>
      </BobScope>
    </Box>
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
