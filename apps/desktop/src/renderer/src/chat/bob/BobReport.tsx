import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Chip from '@mui/joy/Chip';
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
import { BobCenteredState, BobLoading, BobSection } from './BobFrame';
import { BobDownloadButton, BobShareMenu } from './BobShareMenu';
import { BobSignedInBadge } from './BobSignedInBadge';
import {
  BOB_RADIUS,
  BOB_TYPE,
  BOB_WIDTH,
  bobCardGridSx,
  bobCardSx,
  bobSecondaryButtonSx,
  bobToneChipSx,
  type BobTone,
} from './bobStyles';

export type BobReportApi = Pick<
  BobApi,
  'report' | 'rechecks' | 'recheck' | 'screenshot' | 'publishReport' | 'downloadReport'
>;

// Off-screen cards skip layout and paint, so a report with dozens of findings scrolls smoothly.
const offscreenSx = { contentVisibility: 'auto', containIntrinsicSize: 'auto 8rem' } as const;

const ATTENTION = new Set(['fail', 'warn']);

const text = (type: object, color = 'var(--bob-ink)') => ({ ...type, color, m: 0 });
const bodyInk = text(BOB_TYPE.body);
const bodyQuiet = text(BOB_TYPE.body, 'var(--bob-ink-2)');
const smallQuiet = text(BOB_TYPE.small, 'var(--bob-ink-2)');
const smallFaint = text(BOB_TYPE.small, 'var(--bob-ink-3)');
const cardTitleSx = text(BOB_TYPE.cardTitle);

const RESULT_TONE: Record<string, { glyph: string; color: string }> = {
  pass: { glyph: '\u2713', color: 'var(--bob-good)' },
  fail: { glyph: '\u00d7', color: 'var(--bob-bad)' },
  warn: { glyph: '!', color: 'var(--bob-warn-ink)' },
};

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
          <Box
            sx={{
              border: '1px solid var(--bob-line)',
              borderRadius: BOB_RADIUS.sm,
              overflow: 'clip',
              maxWidth: visual.screenshot === 'phone' ? '15rem' : '100%',
            }}
          >
            <Box
              component="img"
              src={src}
              alt={`The ${visual.screenshot} screenshot: ${visual.what}`}
              loading="lazy"
              decoding="async"
              onError={() => setBroken(true)}
              sx={{ display: 'block', width: '100%', height: 'auto' }}
              data-testid={`bob-report-shot-${visual.screenshot}`}
            />
          </Box>
          <Typography component="figcaption" level="inherit" sx={{ ...BOB_TYPE.caption, m: 0 }}>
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
    <BobSection title={title} note={note} testId={testId}>
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, mt: 2 }}>{children}</Box>
    </BobSection>
  );
}

const Card = ({ children, testId }: { children: ReactNode; testId?: string }) => (
  <Box sx={{ ...bobCardSx, ...offscreenSx }} data-testid={testId}>
    {children}
  </Box>
);

const ToneChip = ({ tone, children }: { tone: BobTone; children: ReactNode }) => (
  <Chip size="sm" variant="outlined" sx={bobToneChipSx(tone)}>
    {children}
  </Chip>
);

const WOULD_ACT_TONE: Record<string, BobTone> = { yes: 'good', no: 'bad', conditional: 'warn' };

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
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75 }}>
        <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }}>
          <ToneChip tone="quiet">{finding.tag}</ToneChip>
          <Typography level="inherit" sx={smallFaint}>
            {names.length === 1 ? `${names[0]} only` : names.join(', ')}
          </Typography>
        </Box>
        <Typography level="inherit" sx={cardTitleSx}>
          {finding.title}
        </Typography>
        {finding.quote ? (
          <Typography level="inherit" sx={{ ...bodyInk, fontStyle: 'italic' }}>{`"${finding.quote}"`}</Typography>
        ) : null}
        {finding.verified_absent ? (
          <Typography level="inherit" sx={bodyInk}>{`Not on the page: ${finding.verified_absent}`}</Typography>
        ) : null}
        {finding.visual ? <FindingShot visual={finding.visual} src={shotUrl} want={want} /> : null}
        <Typography level="inherit" sx={bodyQuiet}>
          {`Where it broke: ${finding.whereItBroke}`}
        </Typography>
      </Box>
    </Card>
  );
});

function PanelSection({ report, readerName }: { report: BobRunReport; readerName: (id: string) => string }) {
  const { wouldAct } = report;
  return (
    <Section title="The panel" note="How each reader took the page, in their own words." testId="bob-report-panel">
      <Typography level="inherit" sx={bodyInk} data-testid="bob-report-would-act">
        {`${wouldAct.yes} of ${wouldAct.of} would act, ${wouldAct.conditional} with conditions, ${wouldAct.no} would not.`}
      </Typography>
      {report.failedPersonas.length > 0 && (
        <Typography
          level="inherit"
          sx={text(BOB_TYPE.body, 'var(--bob-warn-ink)')}
          data-testid="bob-report-failed-readers"
        >
          {`${report.failedPersonas.map(readerName).join(', ')} could not finish reading, so the panel is smaller.`}
        </Typography>
      )}
      <Box sx={{ ...bobCardGridSx('16rem'), gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 16rem), 1fr))' }}>
        {report.personaCards.map(card => (
          <Card key={card.personaId} testId={`bob-report-reader-${card.personaId}`}>
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                <Typography level="inherit" sx={{ ...cardTitleSx, flex: 1 }}>
                  {readerName(card.personaId)}
                </Typography>
                <ToneChip tone={WOULD_ACT_TONE[card.read.would_act] ?? 'warn'}>
                  {card.read.would_act === 'conditional' ? 'maybe' : card.read.would_act}
                </ToneChip>
              </Box>
              <Typography level="inherit" sx={bodyInk}>
                {card.read.understood_offer}
              </Typography>
              {card.read.confused.map((item, index) => (
                <Typography key={index} level="inherit" sx={smallQuiet}>
                  {`Confused by "${item.quote}": ${item.why}`}
                </Typography>
              ))}
              {card.read.missing.length > 0 && (
                <Typography level="inherit" sx={smallQuiet}>
                  {`Missing: ${card.read.missing.join('; ')}`}
                </Typography>
              )}
            </Box>
          </Card>
        ))}
      </Box>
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

const recheckButtonSx = {
  width: '1.5rem',
  height: '1.5rem',
  minWidth: 0,
  minHeight: 0,
  p: 0,
  flex: 'none',
  borderRadius: BOB_RADIUS.sm,
  bgcolor: 'var(--bob-panel-2)',
  boxShadow: 'inset 0 0 0 1px var(--bob-line)',
  color: 'var(--bob-ink-2)',
  fontSize: '0.875rem',
  '&:hover': { bgcolor: 'var(--bob-panel-2)', color: 'var(--bob-ink)', boxShadow: 'inset 0 0 0 1px var(--bob-ink-3)' },
  '&:focus-visible': { outline: '2px solid var(--bob-accent)', outlineOffset: '2px' },
} as const;

const recheckResultSx = {
  ...BOB_TYPE.small,
  fontFamily: 'var(--bob-mono)',
  fontSize: '0.75rem',
  py: 0.25,
  px: 0.75,
  borderRadius: BOB_RADIUS.sm,
  bgcolor: 'var(--bob-panel-2)',
  boxShadow: 'inset 0 0 0 1px var(--bob-line)',
  color: 'var(--bob-ink)',
  alignSelf: 'flex-start',
  wordBreak: 'break-word',
} as const;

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
  onRecheck?: (checkId: string) => void;
}) {
  const pending = row?.status === 'pending';
  const glyph = RESULT_TONE[check.status] ?? RESULT_TONE.warn;
  const result = latest ? (RESULT_TONE[latest.state] ?? { glyph: '-', color: 'var(--bob-ink-3)' }) : null;
  return (
    <Box
      sx={{
        py: 1,
        px: 2,
        borderTop: '1px solid var(--bob-line-soft)',
        '&:first-of-type': { borderTop: 'none' },
        ...offscreenSx,
        containIntrinsicSize: 'auto 4rem',
      }}
      data-testid={`bob-report-check-${check.id}`}
    >
      <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1.25 }}>
        <Box
          component="span"
          role="img"
          aria-label={check.status}
          sx={{ width: '0.875rem', flex: 'none', textAlign: 'center', fontWeight: 700, color: glyph.color }}
        >
          {glyph.glyph}
        </Box>
        <Box sx={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 0.25 }}>
          <Typography level="inherit" sx={{ ...bodyInk, wordBreak: 'break-word' }}>
            {check.value}
          </Typography>
          <Typography
            level="inherit"
            sx={{
              ...text(BOB_TYPE.small, 'var(--bob-ink-2)'),
              fontFamily: 'var(--bob-mono)',
              fontSize: '0.75rem',
              wordBreak: 'break-word',
            }}
          >
            {`${check.id} - ${check.evidence}`}
          </Typography>
          {latest && result && !pending && (
            <Box sx={recheckResultSx} data-testid={`bob-report-recheck-result-${check.id}`}>
              <Box component="span" aria-hidden sx={{ color: result.color, fontWeight: 700, mr: 0.75 }}>
                {result.glyph}
              </Box>
              {`Re-checked: ${latest.was === latest.state ? 'still' : 'now'} ${latest.state}. ${latest.value}${
                latest.ruleChanged ? " (this check's rule changed since this report ran)" : ''
              }`}
            </Box>
          )}
          {pending && (
            <Typography
              level="inherit"
              sx={smallQuiet}
              role="status"
              data-testid={`bob-report-recheck-pending-${check.id}`}
            >
              Re-checking...
            </Typography>
          )}
          {row?.status === 'refused' && (
            <Typography
              level="inherit"
              sx={text(BOB_TYPE.small, 'var(--bob-warn-ink)')}
              role="status"
              data-testid={`bob-report-recheck-refused-${check.id}`}
            >
              {row.waitMs !== undefined ? `${row.message} Try again in ${Math.ceil(row.waitMs / 1000)}s.` : row.message}
            </Typography>
          )}
        </Box>
        {onRecheck && (
          <Button
            size="sm"
            variant="plain"
            loading={pending}
            disabled={disabled}
            onClick={() => onRecheck(check.id)}
            title="Fixed it? Re-check just this one. Free."
            aria-label="Re-check this check"
            sx={recheckButtonSx}
            data-testid={`bob-report-recheck-btn-${check.id}`}
          >
            {'\u21bb'}
          </Button>
        )}
      </Box>
    </Box>
  );
});

function MachineReadSection({
  runId,
  read,
  api,
  signedIn,
}: {
  runId: string;
  read: BobMachineRead;
  api: Pick<BobApi, 'rechecks' | 'recheck'>;
  signedIn: boolean;
}) {
  const [latest, setLatest] = useState<Record<string, BobRecheck>>({});
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const [busy, setBusy] = useState(false);
  const [batchNote, setBatchNote] = useState<string | null>(null);
  const live = useRef(true);

  useEffect(() => {
    live.current = !signedIn;
    setLatest({});
    if (signedIn) return;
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
  }, [api, runId, signedIn]);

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
        <Typography level="inherit" sx={bodyInk}>{`Bob's scanner did not read this site: ${read.reason}.`}</Typography>
      </Section>
    );
  }
  if (read.row.unreachable) {
    return (
      <Section title="Search optimization" testId="bob-report-machine">
        <Typography
          level="inherit"
          sx={bodyInk}
        >{`The site did not answer: ${read.row.unreachable.reason}.`}</Typography>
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
        <Typography level="inherit" sx={bodyInk}>
          Nothing needs attention.
        </Typography>
      ) : (
        <>
          <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }}>
            <Typography level="inherit" sx={{ ...cardTitleSx, flex: 1 }}>
              {`Needs attention (${attention.length})`}
            </Typography>
            {!signedIn && toRecheck.length >= 2 && (
              <Button
                size="sm"
                variant="plain"
                disabled={busy}
                onClick={() => void checkMyFixes()}
                sx={bobSecondaryButtonSx}
                data-testid="bob-report-check-fixes-btn"
              >
                Check my fixes
              </Button>
            )}
          </Box>
          {batchNote && (
            <Typography level="inherit" sx={smallQuiet} role="status" data-testid="bob-report-batch-note">
              {batchNote}
            </Typography>
          )}
          {!signedIn && (
            <Typography level="inherit" sx={smallFaint}>
              Re-checks are free.
            </Typography>
          )}
          <Box
            sx={{
              bgcolor: 'var(--bob-panel)',
              border: '1px solid var(--bob-line)',
              borderRadius: BOB_RADIUS.lg,
              overflow: 'hidden',
            }}
          >
            {attention.map(check => (
              <CheckRow
                key={check.id}
                check={check}
                latest={latest[check.id]}
                row={rows[check.id]}
                disabled={busy}
                onRecheck={signedIn ? undefined : id => void recheckOne(id)}
              />
            ))}
          </Box>
        </>
      )}
    </Section>
  );
}

function FullReport({
  run,
  report,
  api,
  signedIn,
}: {
  run: BobFullRun;
  report: BobRunReport;
  api: BobReportApi;
  signedIn: boolean;
}) {
  const shots = useShotUrls(api, run._id);
  const readers = report.header.panel?.readers;
  const readerName = useMemo(() => {
    const names = new Map((readers ?? []).map(reader => [reader.id, reader.name]));
    return (id: string) => names.get(id) ?? id;
  }, [readers]);
  const machineRead = report.machineRead ?? run.machineRead;
  const { findings, splits } = report.merge;

  return (
    <Box>
      <Box sx={{ mb: 9 }} data-testid="bob-report-overview">
        <Box component="h1" sx={{ ...BOB_TYPE.reportTitle, m: 0, overflowWrap: 'anywhere' }}>
          {report.header.url}
        </Box>
        <Typography level="inherit" sx={{ ...bodyQuiet, mt: 0.5 }}>
          {[report.header.panel?.label, report.header.date].filter(Boolean).join(' - ')}
        </Typography>
        {signedIn && (
          <Box sx={{ mt: 1 }}>
            <BobSignedInBadge testId="bob-report-signed-in-badge" />
          </Box>
        )}
        <Typography
          level="inherit"
          sx={{ ...text(BOB_TYPE.bodyLg), mt: 2.5, maxWidth: BOB_WIDTH.prose }}
          data-testid="bob-report-verdict"
        >
          {report.merge.verdict_summary}
        </Typography>
      </Box>
      {!report.scanOnly && <PanelSection report={report} readerName={readerName} />}
      {!report.scanOnly && (
        <Section title="What the readers found" testId="bob-report-findings">
          {findings.length === 0 ? (
            <Typography level="inherit" sx={bodyInk}>
              The readers raised no findings.
            </Typography>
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
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
                <Typography level="inherit" sx={smallFaint}>
                  {`${split.personas_a.map(readerName).join(', ')} vs ${split.personas_b.map(readerName).join(', ')}`}
                </Typography>
                <Typography level="inherit" sx={bodyInk}>
                  {split.insight}
                </Typography>
                {split.receipt ? (
                  <Typography
                    level="inherit"
                    sx={{ ...smallQuiet, fontStyle: 'italic' }}
                  >{`"${split.receipt}"`}</Typography>
                ) : null}
              </Box>
            </Card>
          ))}
        </Section>
      )}
      {machineRead && <MachineReadSection runId={run._id} read={machineRead} api={api} signedIn={signedIn} />}
      {report.limits.length > 0 && (
        <Section title="Limits of this read" testId="bob-report-limits">
          {report.limits.map((limit, index) => (
            <Typography key={index} level="inherit" sx={{ ...smallFaint, maxWidth: BOB_WIDTH.prose }}>
              {limit}
            </Typography>
          ))}
        </Section>
      )}
    </Box>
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
  actionsTarget,
  comparePicker,
  signedIn: signedInHint,
}: {
  runId: string;
  api: BobReportApi;
  /** The agent view's flag. Either report response can mark this run as signed in. */
  signedIn: boolean | null | undefined;
  /** The run's markdown from the agent view, shown when the full report is not ready. */
  reportMarkdown?: string | null;
  /** When set, the share and download actions render into this element (the page header) instead of above the title. */
  actionsTarget?: HTMLElement | null;
  /** The comparison picker for ordinary reports. */
  comparePicker?: ReactNode;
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

  const signedIn = signedInHint === true || (load.status === 'ready' && load.run.signedIn === true);

  let body: ReactNode;
  if (load.status === 'loading') {
    body = <BobLoading label="Loading the report" testId="bob-report-loading" />;
  } else if (load.status === 'ready' && load.run.status === 'failed') {
    const machineRead = load.run.machineRead;
    body = (
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <BobCenteredState
          testId="bob-report-failed"
          title="Bob couldn't finish this read"
          body={load.run.error || 'The read stopped before it finished.'}
        />
        {signedIn && (
          <Box>
            <BobSignedInBadge testId="bob-report-signed-in-badge" />
          </Box>
        )}
        {machineRead && <MachineReadSection runId={load.run._id} read={machineRead} api={api} signedIn={signedIn} />}
      </Box>
    );
  } else if (load.status === 'ready' && load.run.status === 'reading') {
    body = (
      <Typography level="inherit" sx={bodyInk} data-testid="bob-report-reading">
        Bob is still reading this site. The report appears here once it finishes.
      </Typography>
    );
  } else if (load.status === 'ready' && load.run.report) {
    body = <FullReport run={load.run} report={load.run.report} api={api} signedIn={signedIn} />;
  } else if (reportMarkdown) {
    body = (
      <Box sx={{ fontSize: 'sm' }} data-testid="bob-report-markdown">
        {signedIn && (
          <Box sx={{ mb: 2 }}>
            <BobSignedInBadge testId="bob-report-signed-in-badge" />
          </Box>
        )}
        <ReplyMarkdown text={reportMarkdown} />
      </Box>
    );
  } else {
    body = (
      <Box sx={{ pt: 6 }}>
        <BobCenteredState
          testId="bob-report-error"
          title="Could not open this report"
          body={load.status === 'error' ? load.message : 'This report is not ready yet.'}
          actions={
            <Button
              size="sm"
              variant="plain"
              onClick={() => setAttempt(n => n + 1)}
              sx={bobSecondaryButtonSx}
              data-testid="bob-report-retry-btn"
            >
              Try again
            </Button>
          }
        />
      </Box>
    );
  }

  const canUseReportActions =
    (load.status === 'ready' && load.run.status === 'ok') || (load.status === 'error' && Boolean(reportMarkdown));

  const actions = canUseReportActions ? (
    <Box
      sx={{
        display: 'flex',
        alignItems: 'flex-start',
        gap: 1.5,
        ...(actionsTarget ? {} : { justifyContent: 'flex-end', mb: 2 }),
      }}
      data-testid="bob-report-actions"
    >
      {!signedIn && <BobShareMenu publish={() => api.publishReport(runId)} testId="bob-report-share" />}
      <BobDownloadButton runId={runId} api={api} />
    </Box>
  ) : null;

  return (
    <Box sx={{ flex: 1, minHeight: 0, overflowY: 'auto', ...thinScrollbarSx }} data-testid="bob-report">
      <Box
        sx={{
          width: { xs: 'min(60rem, calc(100% - 2rem))', sm: BOB_WIDTH.report },
          mx: 'auto',
          py: { xs: 3, sm: 4 },
        }}
      >
        {actions && (actionsTarget ? createPortal(actions, actionsTarget) : actions)}
        {body}
        {load.status !== 'loading' && !signedIn && comparePicker}
      </Box>
    </Box>
  );
}
