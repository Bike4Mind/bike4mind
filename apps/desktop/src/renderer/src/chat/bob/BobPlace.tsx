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
import Tabs from '@mui/joy/Tabs';
import Typography from '@mui/joy/Typography';
import type { BobApi, BobFailure, BobPackSource, BobQuota, BobRun, BobSuggestion } from '@shared/bob';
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
import { BobReport } from './BobReport';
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

const CLASSIFY_PAUSE_MS = 1500;

const looksLikeSite = (value: string) => /\S\.\S/.test(value);

interface PanelChoice {
  packId: string;
  source: BobPackSource;
  /** The address a `router` choice was suggested for. */
  routedFor?: string;
}

interface SuggestionFor {
  url: string;
  suggestion: BobSuggestion;
}

function BobStart({
  api,
  lists,
  payer,
  onStarted,
}: {
  api: BobApi;
  lists: BobLists;
  payer: { id: string; name: string } | null;
  onStarted: (runId: string) => void;
}) {
  const [url, setUrl] = useState('');
  const [starting, setStarting] = useState(false);
  const [failure, setFailure] = useState<BobFailure | null>(null);
  const [quota, setQuota] = useState<BobQuota | null>(null);
  const [quotaError, setQuotaError] = useState<string | null>(null);
  const [choice, setChoice] = useState<PanelChoice>({ packId: DEFAULT_PACK_ID, source: 'default' });
  const [offer, setOffer] = useState<SuggestionFor | null>(null);
  const asked = useRef(new Set<string>());
  const latest = useRef(api);
  latest.current = api;
  const choiceRef = useRef(choice);
  choiceRef.current = choice;
  const urlRef = useRef(url);
  urlRef.current = url;

  const customPanel = isCustomPanelId(choice.packId)
    ? (lists.panels ?? []).find(panel => panel.id === choice.packId)
    : undefined;
  const customReaders = !!customPanel?.readers.some(isCustomReaderId);
  const shortPanel = customPanel && customPanel.readers.length < PANEL_READERS_MIN ? customPanel : undefined;

  // A custom panel the selected account does not have (an account switch, a delete) falls back to the default.
  useEffect(() => {
    if (lists.panels && isCustomPanelId(choice.packId) && !lists.panels.some(panel => panel.id === choice.packId)) {
      setChoice({ packId: DEFAULT_PACK_ID, source: 'default' });
    }
  }, [lists.panels, choice.packId]);

  const suggest = useCallback((raw: string) => {
    const site = raw.trim();
    if (!looksLikeSite(site) || asked.current.has(site)) return;
    asked.current.add(site);
    latest.current.classify({ url: site }).then(
      result => {
        if (!result.ok || !result.suggestion || urlRef.current.trim() !== site) return;
        const { suggestion } = result;
        if (suggestion.archetype === 'unknown' || !findPack(suggestion.suggestedPackId)) return;
        if (choiceRef.current.source === 'user') return;
        if (suggestion.confidence === 'high') {
          setChoice({ packId: suggestion.suggestedPackId, source: 'router', routedFor: site });
          setOffer(null);
        } else if (suggestion.suggestedPackId !== choiceRef.current.packId) {
          setOffer({ url: site, suggestion });
        }
      },
      () => {}
    );
  }, []);

  useEffect(() => {
    if (!looksLikeSite(url)) return;
    const timer = setTimeout(() => suggest(url), CLASSIFY_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [url, suggest]);

  // Read again whenever the payer changes: the quota is the selected account's.
  useEffect(() => {
    let live = true;
    latest.current.quota(customReaders ? { customReaders: true } : undefined).then(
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
  }, [payer?.id, customReaders]);

  const pick = (packId: string) => {
    setChoice({ packId, source: 'user' });
    setOffer(null);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = url.trim();
    if (!trimmed || starting) return;
    setStarting(true);
    setFailure(null);
    // A suggestion made for another address is the user's pick by the time it is sent.
    const packSource: BobPackSource =
      choice.source === 'router' && choice.routedFor !== trimmed ? 'user' : choice.source;
    let result: Awaited<ReturnType<BobApi['start']>>;
    try {
      result = await api.start({ url: trimmed, packId: choice.packId, packSource });
    } catch (error) {
      result = { ok: false, kind: 'failed', error: messageOf(error) };
    }
    if (result.ok) {
      onStarted(result.runId);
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
              onBlur={() => suggest(url)}
              slotProps={{ input: { 'data-testid': 'bob-url-input', 'aria-label': 'Website' } }}
            />
            {urlError && <FormHelperText data-testid="bob-url-error">{urlError}</FormHelperText>}
          </FormControl>
          <FormControl>
            <FormLabel>Panel</FormLabel>
            <Select
              value={choice.packId}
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
            {choice.source === 'router' && (
              <FormHelperText data-testid="bob-panel-suggested">Bob suggested this panel for the site.</FormHelperText>
            )}
            {shortPanel && (
              <FormHelperText data-testid="bob-panel-short">
                {`${shortPanel.name} has ${shortPanel.readers.length} readers. A read takes at least ${PANEL_READERS_MIN}; edit it on the Panels page.`}
              </FormHelperText>
            )}
            {offer && (
              <FormHelperText data-testid="bob-panel-offer">
                {`Bob thinks the ${findPack(offer.suggestion.suggestedPackId)?.label ?? 'another panel'} may suit this site.`}
                <Button
                  size="sm"
                  variant="plain"
                  onClick={() => {
                    setChoice({ packId: offer.suggestion.suggestedPackId, source: 'router', routedFor: offer.url });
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

function BobRunView({ api, runId, onStartOver }: { api: BobApi; runId: string; onStartOver: () => void }) {
  const { run, error, stopped, retry } = useBobRun(api, runId);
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

type BobView = 'read' | 'panels' | 'readers';

function BobPlaceBody({ api, accountKey }: { api: BobApi; accountKey: string }) {
  const { selection } = useAccountSelection();
  const payer = selection?.selected ?? null;
  const lists = useBobLists(api, payer?.id ?? null);
  const [view, setView] = useState<BobView>('read');
  const [runId, setRunId] = useState<string | null>(() => readOpenRun(accountKey));
  const open = useCallback(
    (next: string | null) => {
      writeOpenRun(accountKey, next);
      setRunId(next);
    },
    [accountKey]
  );
  return (
    <Stack sx={{ flex: 1, minWidth: 0, minHeight: 0, bgcolor: 'background.surface' }} data-testid="bob-place">
      <Tabs
        value={view}
        onChange={(_event, value) => value && setView(value as BobView)}
        sx={{ bgcolor: 'transparent', px: 3, pt: 1.5 }}
      >
        <TabList size="sm" disableUnderline>
          <Tab value="read" data-testid="bob-tab-read">
            Read a site
          </Tab>
          <Tab value="panels" data-testid="bob-tab-panels">
            Panels
          </Tab>
          <Tab value="readers" data-testid="bob-tab-readers">
            Readers
          </Tab>
        </TabList>
      </Tabs>
      <Box sx={{ flex: 1, minHeight: 0, overflowY: 'auto', px: 3, py: 2.5, ...thinScrollbarSx }}>
        {view === 'panels' ? (
          <Box sx={{ maxWidth: '40rem', mx: 'auto' }}>
            <BobPanels api={api} lists={lists} />
          </Box>
        ) : view === 'readers' ? (
          <Box sx={{ maxWidth: '40rem', mx: 'auto' }}>
            <BobReaders api={api} lists={lists} />
          </Box>
        ) : runId ? (
          <BobRunView api={api} runId={runId} onStartOver={() => open(null)} />
        ) : (
          <BobStart api={api} lists={lists} payer={payer} onStarted={open} />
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
