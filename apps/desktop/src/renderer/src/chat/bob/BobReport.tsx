import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Chip from '@mui/joy/Chip';
import CircularProgress from '@mui/joy/CircularProgress';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type {
  BobApi,
  BobCheck,
  BobFailure,
  BobFinding,
  BobFullRun,
  BobMachineRead,
  BobRecheck,
  BobRunReport,
  BobScreenshotView,
  BobVisual,
} from '@shared/bob';
import { thinScrollbarSx } from '../layout';
import { ReplyMarkdown } from '../markdown/ReplyMarkdown';
import { BobDownloadButton, BobShareMenu } from './BobShareMenu';

export type BobReportApi = Pick<
  BobApi,
  'report' | 'rechecks' | 'recheck' | 'screenshot' | 'publishReport' | 'downloadReport'
>;

// Off-screen cards skip layout and paint, so a report with dozens of findings scrolls smoothly.
const offscreenSx = { contentVisibility: 'auto', containIntrinsicSize: 'auto 8rem' } as const;

const ATTENTION = new Set(['fail', 'warn']);

/** One object URL per screenshot view for the whole report, fetched on first ask and revoked on unmount. */
function useShotUrls(api: Pick<BobApi, 'screenshot'>, runId: string) {
  const [urls, setUrls] = useState<Partial<Record<BobScreenshotView, string>>>({});
  const asked = useRef(new Set<BobScreenshotView>());
  const generation = useRef<{ live: boolean; made: string[] }>({ live: true, made: [] });

  useEffect(() => {
    const current = { live: true, made: [] as string[] };
    generation.current = current;
    asked.current = new Set();
    setUrls({});
    return () => {
      current.live = false;
      for (const url of current.made) URL.revokeObjectURL(url);
    };
  }, [api, runId]);

  const want = useCallback(
    (view: BobScreenshotView) => {
      if (asked.current.has(view)) return;
      asked.current.add(view);
      const current = generation.current;
      api.screenshot({ runId, view }).then(
        result => {
          if (!current.live || !result.ok) return;
          const blob = new Blob([new Uint8Array(result.screenshot.bytes)], { type: result.screenshot.mimeType });
          const url = URL.createObjectURL(blob);
          current.made.push(url);
          setUrls(previous => ({ ...previous, [view]: url }));
        },
        () => undefined
      );
    },
    [api, runId]
  );
  return { urls, want };
}

function useNearViewport<T extends Element>(): [(node: T | null) => void, boolean] {
  const [node, setNode] = useState<T | null>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    if (!node || near) return;
    if (typeof IntersectionObserver === 'undefined') {
      setNear(true);
      return;
    }
    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(entry => entry.isIntersecting)) setNear(true);
      },
      { rootMargin: '400px' }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [node, near]);
  return [setNode, near];
}

const AREA_WORDS: Record<BobVisual['area'], string> = { top: 'top', middle: 'middle', bottom: 'bottom' };

function FindingShot({
  visual,
  src,
  want,
}: {
  visual: BobVisual;
  src?: string;
  want: (view: BobScreenshotView) => void;
}) {
  const [ref, near] = useNearViewport<HTMLDivElement>();
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    if (near) want(visual.screenshot);
  }, [near, want, visual.screenshot]);
  return (
    <Box ref={ref} sx={{ minHeight: src ? undefined : '1px' }}>
      {src && !broken && (
        <Box component="figure" sx={{ m: 0, display: 'flex', flexDirection: 'column', gap: 0.5 }}>
          <img
            src={src}
            alt={`The ${visual.screenshot} screenshot: ${visual.what}`}
            loading="lazy"
            decoding="async"
            onError={() => setBroken(true)}
            style={{
              display: 'block',
              maxWidth: visual.screenshot === 'phone' ? '15rem' : '100%',
              height: 'auto',
              border: '1px solid var(--joy-palette-divider)',
              borderRadius: '0.375rem',
            }}
            data-testid={`bob-report-shot-${visual.screenshot}`}
          />
          <Typography component="figcaption" level="body-xs" textColor="text.tertiary">
            {`Seen in the ${AREA_WORDS[visual.area]} third of the ${visual.screenshot} view.`}
          </Typography>
        </Box>
      )}
    </Box>
  );
}

function Section({
  title,
  note,
  children,
  testId,
}: {
  title: string;
  note?: string;
  children: ReactNode;
  testId: string;
}) {
  return (
    <Stack spacing={1} component="section" data-testid={testId}>
      <Typography level="title-md" component="h2">
        {title}
      </Typography>
      {note && (
        <Typography level="body-sm" textColor="text.tertiary">
          {note}
        </Typography>
      )}
      {children}
    </Stack>
  );
}

const Card = ({ children, testId }: { children: ReactNode; testId?: string }) => (
  <Box
    sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 'md', p: 1.5, ...offscreenSx }}
    data-testid={testId}
  >
    {children}
  </Box>
);

const FindingCard = memo(function FindingCard({
  finding,
  index,
  readerName,
  shotUrl,
  want,
}: {
  finding: BobFinding;
  index: number;
  readerName: (id: string) => string;
  shotUrl?: string;
  want: (view: BobScreenshotView) => void;
}) {
  const names = finding.personas.map(readerName);
  return (
    <Card testId={`bob-report-finding-${index}`}>
      <Stack spacing={0.75}>
        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
          <Chip size="sm" variant="soft">
            {finding.tag}
          </Chip>
          <Typography level="body-xs" textColor="text.tertiary">
            {names.length === 1 ? `${names[0]} only` : names.join(', ')}
          </Typography>
        </Stack>
        <Typography level="title-sm">{finding.title}</Typography>
        {finding.quote ? (
          <Typography level="body-sm" sx={{ fontStyle: 'italic' }}>{`"${finding.quote}"`}</Typography>
        ) : null}
        {finding.verified_absent ? (
          <Typography level="body-sm">{`Not on the page: ${finding.verified_absent}`}</Typography>
        ) : null}
        {finding.visual ? <FindingShot visual={finding.visual} src={shotUrl} want={want} /> : null}
        <Typography level="body-sm" textColor="text.secondary">
          {`Where it broke: ${finding.whereItBroke}`}
        </Typography>
      </Stack>
    </Card>
  );
});

function PanelSection({ report, readerName }: { report: BobRunReport; readerName: (id: string) => string }) {
  const { wouldAct } = report;
  return (
    <Section title="The panel" note="How each reader took the page, in their own words." testId="bob-report-panel">
      <Typography level="body-sm" data-testid="bob-report-would-act">
        {`${wouldAct.yes} of ${wouldAct.of} would act, ${wouldAct.conditional} with conditions, ${wouldAct.no} would not.`}
      </Typography>
      {report.failedPersonas.length > 0 && (
        <Typography level="body-sm" color="warning" data-testid="bob-report-failed-readers">
          {`${report.failedPersonas.map(readerName).join(', ')} could not finish reading, so the panel is smaller.`}
        </Typography>
      )}
      {report.personaCards.map(card => (
        <Card key={card.personaId} testId={`bob-report-reader-${card.personaId}`}>
          <Stack spacing={0.5}>
            <Stack direction="row" spacing={1} alignItems="center">
              <Typography level="title-sm" sx={{ flex: 1 }}>
                {readerName(card.personaId)}
              </Typography>
              <Chip
                size="sm"
                variant="soft"
                color={card.read.would_act === 'yes' ? 'success' : card.read.would_act === 'no' ? 'danger' : 'warning'}
              >
                {card.read.would_act === 'conditional' ? 'maybe' : card.read.would_act}
              </Chip>
            </Stack>
            <Typography level="body-sm">{card.read.understood_offer}</Typography>
            {card.read.confused.map((item, index) => (
              <Typography key={index} level="body-xs" textColor="text.secondary">
                {`Confused by "${item.quote}": ${item.why}`}
              </Typography>
            ))}
            {card.read.missing.length > 0 && (
              <Typography level="body-xs" textColor="text.secondary">
                {`Missing: ${card.read.missing.join('; ')}`}
              </Typography>
            )}
          </Stack>
        </Card>
      ))}
    </Section>
  );
}

type RowState = { status: 'pending' } | { status: 'refused'; message: string; waitMs?: number };

function refusalWords(failure: BobFailure): { message: string; waitMs?: number } {
  // Bob's cooldown and window refusals already say how long to wait; the others say it here.
  const sayWait = failure.retryAfterMs !== undefined && (failure.limit === 'busy' || failure.limit === 'crawl-delay');
  return { message: failure.error, ...(sayWait ? { waitMs: failure.retryAfterMs } : {}) };
}

/** A batch keeps going past a second press, a busy run, or a check that cannot be re-checked; anything else stops it. */
function stopsBatch(failure: BobFailure): boolean {
  if (failure.limit === 'cooldown' || failure.limit === 'busy') return false;
  if (failure.kind === 'refused' && failure.limit === undefined) return false;
  return true;
}

const CheckRow = memo(function CheckRow({
  check,
  latest,
  row,
  disabled,
  onRecheck,
}: {
  check: BobCheck;
  latest?: BobRecheck;
  row?: RowState;
  disabled: boolean;
  onRecheck: (checkId: string) => void;
}) {
  const pending = row?.status === 'pending';
  return (
    <Box
      sx={{
        py: 1,
        borderBottom: '1px solid',
        borderColor: 'divider',
        ...offscreenSx,
        containIntrinsicSize: 'auto 4rem',
      }}
      data-testid={`bob-report-check-${check.id}`}
    >
      <Stack direction="row" spacing={1} alignItems="flex-start">
        <Chip size="sm" variant="soft" color={check.status === 'fail' ? 'danger' : 'warning'}>
          {check.status}
        </Chip>
        <Stack sx={{ flex: 1, minWidth: 0 }} spacing={0.25}>
          <Typography level="body-sm" sx={{ wordBreak: 'break-word' }}>
            {check.value}
          </Typography>
          <Typography level="body-xs" textColor="text.tertiary" sx={{ wordBreak: 'break-word' }}>
            {`${check.id} - ${check.evidence}`}
          </Typography>
          {latest && !pending && (
            <Typography level="body-xs" data-testid={`bob-report-recheck-result-${check.id}`}>
              {`Re-checked: ${latest.was === latest.state ? 'still' : 'now'} ${latest.state}. ${latest.value}${
                latest.ruleChanged ? " (this check's rule changed since this report ran)" : ''
              }`}
            </Typography>
          )}
          {pending && (
            <Typography level="body-xs" role="status" data-testid={`bob-report-recheck-pending-${check.id}`}>
              Re-checking...
            </Typography>
          )}
          {row?.status === 'refused' && (
            <Typography
              level="body-xs"
              color="warning"
              role="status"
              data-testid={`bob-report-recheck-refused-${check.id}`}
            >
              {row.waitMs !== undefined ? `${row.message} Try again in ${Math.ceil(row.waitMs / 1000)}s.` : row.message}
            </Typography>
          )}
        </Stack>
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          loading={pending}
          disabled={disabled}
          onClick={() => onRecheck(check.id)}
          title="Fixed it? Re-check just this one. Free."
          data-testid={`bob-report-recheck-btn-${check.id}`}
        >
          Re-check
        </Button>
      </Stack>
    </Box>
  );
});

function MachineReadSection({
  runId,
  read,
  api,
}: {
  runId: string;
  read: BobMachineRead;
  api: Pick<BobApi, 'rechecks' | 'recheck'>;
}) {
  const [latest, setLatest] = useState<Record<string, BobRecheck>>({});
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const [busy, setBusy] = useState(false);
  const [batchNote, setBatchNote] = useState<string | null>(null);
  const live = useRef(true);

  useEffect(() => {
    live.current = true;
    setLatest({});
    api.rechecks(runId).then(
      result => {
        if (!live.current || !result.ok) return;
        const byCheck: Record<string, BobRecheck> = {};
        for (const recheck of result.rechecks) byCheck[recheck.checkId] = recheck;
        // A recheck finished while history loaded is newer than the snapshot.
        setLatest(previous => ({ ...byCheck, ...previous }));
      },
      () => undefined
    );
    return () => {
      live.current = false;
    };
  }, [api, runId]);

  const runOne = useCallback(
    async (checkId: string, batchId?: string): Promise<BobFailure | null> => {
      setRows(previous => ({ ...previous, [checkId]: { status: 'pending' } }));
      let result: Awaited<ReturnType<BobApi['recheck']>>;
      try {
        result = await api.recheck(batchId === undefined ? { runId, checkId } : { runId, checkId, batchId });
      } catch {
        result = { ok: false, kind: 'failed', error: 'The re-check could not be sent.' };
      }
      if (!live.current) return null;
      if (result.ok) {
        const recheck = result.recheck;
        setLatest(previous => ({ ...previous, [checkId]: recheck }));
        setRows(previous => {
          const next = { ...previous };
          delete next[checkId];
          return next;
        });
        return null;
      }
      const failure = result;
      setRows(previous => ({ ...previous, [checkId]: { status: 'refused', ...refusalWords(failure) } }));
      return failure;
    },
    [api, runId]
  );

  const recheckOne = useCallback(
    async (checkId: string) => {
      setBusy(true);
      setBatchNote(null);
      await runOne(checkId);
      if (live.current) setBusy(false);
    },
    [runOne]
  );

  if (read.kind !== 'scanned') {
    return (
      <Section title="Search optimization" testId="bob-report-machine">
        <Typography level="body-sm">{`Bob's scanner did not read this site: ${read.reason}.`}</Typography>
      </Section>
    );
  }
  if (read.row.unreachable) {
    return (
      <Section title="Search optimization" testId="bob-report-machine">
        <Typography level="body-sm">{`The site did not answer: ${read.row.unreachable.reason}.`}</Typography>
      </Section>
    );
  }

  const attention = read.row.checks.filter(check => ATTENTION.has(check.status));
  const toRecheck = attention.filter(check => {
    const last = latest[check.id];
    return !(last && last.state === 'pass');
  });

  const checkMyFixes = async () => {
    setBusy(true);
    setBatchNote(null);
    const batchId = crypto.randomUUID();
    let fixed = 0;
    let done = 0;
    for (const check of toRecheck) {
      setBatchNote(`Re-checking ${done + 1} of ${toRecheck.length}...`);
      const failure = await runOne(check.id, batchId);
      if (!live.current) return;
      done += 1;
      if (failure && stopsBatch(failure)) {
        setBatchNote(failure.error);
        setBusy(false);
        return;
      }
      if (!failure) fixed += 1;
    }
    setBatchNote(`Re-checked ${fixed} of ${toRecheck.length}.`);
    setBusy(false);
  };

  const pct = read.row.scores.total.pct;
  return (
    <Section
      title="Search optimization"
      note={pct === null ? 'Nothing on this scan could be scored.' : `Scored ${Math.round(pct)}% on this scan.`}
      testId="bob-report-machine"
    >
      {attention.length === 0 ? (
        <Typography level="body-sm">Nothing needs attention.</Typography>
      ) : (
        <>
          <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
            <Typography level="title-sm" sx={{ flex: 1 }}>
              {`Needs attention (${attention.length})`}
            </Typography>
            {toRecheck.length >= 2 && (
              <Button
                size="sm"
                variant="soft"
                disabled={busy}
                onClick={() => void checkMyFixes()}
                data-testid="bob-report-check-fixes-btn"
              >
                Check my fixes
              </Button>
            )}
          </Stack>
          {batchNote && (
            <Typography level="body-xs" role="status" data-testid="bob-report-batch-note">
              {batchNote}
            </Typography>
          )}
          <Typography level="body-xs" textColor="text.tertiary">
            Re-checks are free.
          </Typography>
          <Box>
            {attention.map(check => (
              <CheckRow
                key={check.id}
                check={check}
                latest={latest[check.id]}
                row={rows[check.id]}
                disabled={busy}
                onRecheck={id => void recheckOne(id)}
              />
            ))}
          </Box>
        </>
      )}
    </Section>
  );
}

function FullReport({ run, report, api }: { run: BobFullRun; report: BobRunReport; api: BobReportApi }) {
  const shots = useShotUrls(api, run._id);
  const readers = report.header.panel?.readers;
  const readerName = useMemo(() => {
    const names = new Map((readers ?? []).map(reader => [reader.id, reader.name]));
    return (id: string) => names.get(id) ?? id;
  }, [readers]);
  const machineRead = report.machineRead ?? run.machineRead;
  const { findings, splits } = report.merge;

  return (
    <Stack spacing={3}>
      <Stack spacing={0.5} data-testid="bob-report-overview">
        <Typography level="h3" component="h1">
          {report.header.url}
        </Typography>
        <Typography level="body-xs" textColor="text.tertiary">
          {[report.header.panel?.label, report.header.date].filter(Boolean).join(' - ')}
        </Typography>
        <Typography level="body-md" data-testid="bob-report-verdict">
          {report.merge.verdict_summary}
        </Typography>
      </Stack>
      {!report.scanOnly && <PanelSection report={report} readerName={readerName} />}
      {!report.scanOnly && (
        <Section title="What the readers found" testId="bob-report-findings">
          {findings.length === 0 ? (
            <Typography level="body-sm">The readers raised no findings.</Typography>
          ) : (
            findings.map((finding, index) => (
              <FindingCard
                key={index}
                finding={finding}
                index={index}
                readerName={readerName}
                shotUrl={finding.visual ? shots.urls[finding.visual.screenshot] : undefined}
                want={shots.want}
              />
            ))
          )}
        </Section>
      )}
      {splits.length > 0 && (
        <Section title="Where they split" testId="bob-report-splits">
          {splits.map((split, index) => (
            <Card key={index}>
              <Typography level="body-xs" textColor="text.tertiary">
                {`${split.personas_a.map(readerName).join(', ')} vs ${split.personas_b.map(readerName).join(', ')}`}
              </Typography>
              <Typography level="body-sm">{split.insight}</Typography>
              {split.receipt ? (
                <Typography level="body-xs" sx={{ fontStyle: 'italic' }}>{`"${split.receipt}"`}</Typography>
              ) : null}
            </Card>
          ))}
        </Section>
      )}
      {machineRead && <MachineReadSection runId={run._id} read={machineRead} api={api} />}
      {report.limits.length > 0 && (
        <Section title="Limits of this read" testId="bob-report-limits">
          {report.limits.map((limit, index) => (
            <Typography key={index} level="body-xs" textColor="text.tertiary">
              {limit}
            </Typography>
          ))}
        </Section>
      )}
    </Stack>
  );
}

type Load = { status: 'loading' } | { status: 'ready'; run: BobFullRun } | { status: 'error'; message: string };

/**
 * A Bob run's report: the full run from `GET bob-run?id=`, drawn like the web report view, with lazy
 * screenshots and inline re-checks. When the full shape is not readable it falls back to `reportMarkdown`.
 */
export function BobReport({
  runId,
  api,
  reportMarkdown,
}: {
  runId: string;
  api: BobReportApi;
  /** The run's markdown from the agent view, shown when the full report is not ready. */
  reportMarkdown?: string | null;
}) {
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setLoad({ status: 'loading' });
    api.report(runId).then(
      result => {
        if (!live) return;
        setLoad(result.ok ? { status: 'ready', run: result.run } : { status: 'error', message: result.error });
      },
      () => live && setLoad({ status: 'error', message: 'Reading the report failed.' })
    );
    return () => {
      live = false;
    };
  }, [api, runId, attempt]);

  let body: ReactNode;
  if (load.status === 'loading') {
    body = (
      <Stack alignItems="center" sx={{ mt: 12 }} data-testid="bob-report-loading">
        <CircularProgress size="sm" />
      </Stack>
    );
  } else if (load.status === 'ready' && load.run.status === 'failed') {
    const machineRead = load.run.machineRead;
    body = (
      <Stack spacing={3}>
        <Stack spacing={0.75} data-testid="bob-report-failed">
          <Typography level="title-lg">{"Bob couldn't finish this read"}</Typography>
          <Typography level="body-sm">{load.run.error || 'The read stopped before it finished.'}</Typography>
        </Stack>
        {machineRead && <MachineReadSection runId={load.run._id} read={machineRead} api={api} />}
      </Stack>
    );
  } else if (load.status === 'ready' && load.run.status === 'reading') {
    body = (
      <Typography level="body-sm" data-testid="bob-report-reading">
        Bob is still reading this site. The report appears here once it finishes.
      </Typography>
    );
  } else if (load.status === 'ready' && load.run.report) {
    body = <FullReport run={load.run} report={load.run.report} api={api} />;
  } else if (reportMarkdown) {
    body = (
      <Box sx={{ fontSize: 'sm' }} data-testid="bob-report-markdown">
        <ReplyMarkdown text={reportMarkdown} />
      </Box>
    );
  } else {
    body = (
      <Stack spacing={1} alignItems="center" sx={{ mt: 12, textAlign: 'center' }} data-testid="bob-report-error">
        <Typography level="title-md">Could not open this report</Typography>
        <Typography level="body-sm" textColor="text.tertiary">
          {load.status === 'error' ? load.message : 'This report is not ready yet.'}
        </Typography>
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          onClick={() => setAttempt(n => n + 1)}
          data-testid="bob-report-retry-btn"
        >
          Try again
        </Button>
      </Stack>
    );
  }

  const canUseReportActions =
    (load.status === 'ready' && load.run.status === 'ok') || (load.status === 'error' && Boolean(reportMarkdown));

  return (
    <Box sx={{ flex: 1, minHeight: 0, overflowY: 'auto', px: 3, py: 2.5, ...thinScrollbarSx }} data-testid="bob-report">
      {canUseReportActions && (
        <Stack direction="row" spacing={1} alignItems="flex-start" sx={{ mb: 2 }} data-testid="bob-report-actions">
          <BobShareMenu publish={() => api.publishReport(runId)} testId="bob-report-share" />
          <BobDownloadButton runId={runId} api={api} />
        </Stack>
      )}
      {body}
    </Box>
  );
}
