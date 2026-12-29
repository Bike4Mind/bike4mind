import { useState, type ReactNode } from 'react';
import { Box, LinearProgress, Link, Stack, Typography } from '@mui/joy';
import {
  REVERSIBLE_TIER_ENFORCE_BAR,
  SHADOW_DETECTION_ENFORCE_BAR,
  isReviewOnlyCompletionDetector,
  shadowDetectionPrecision,
  shadowDetectionReadiness,
  type ShadowDetectionBar,
  type ShadowDetectionSummaryRow,
} from '@bike4mind/common';
import { DETECTOR_LABELS } from './shadowDetectorLabels';
import { PRECISION_NOTE, TermHelp } from './shadowDetectionExplainer';
import { AnalyticsTermHelp } from './EventMetrics/components/AnalyticsTermHelp';
import { Dash, DataTable, SectionCard, type DataColumn } from './shared';

type SummaryRow = ShadowDetectionSummaryRow;

/** A detector's newest rules version, with how many older ones it has, or one of those older versions. */
type AccuracyRow = { summary: SummaryRow; olderVersions: number; isOlder: boolean };

const rowTestId = ({ summary }: AccuracyRow) =>
  `shadow-detection-summary-${summary.detector}-v${summary.policyVersion}`;

const clearVerdicts = (row: SummaryRow) => row.confirmedAbuse + row.legitimateHuman + row.legitimateAutomation;

/** One row per detector, on its newest rules version; an expanded detector's older versions follow it. */
function accuracyRows(summary: readonly SummaryRow[], expanded: ReadonlySet<string>): AccuracyRow[] {
  const byDetector = new Map<string, SummaryRow[]>();
  for (const row of summary) byDetector.set(row.detector, [...(byDetector.get(row.detector) ?? []), row]);
  return [...byDetector.entries()].flatMap(([detector, versions]) => {
    const [newest, ...older] = [...versions].sort((a, b) => b.policyVersion - a.policyVersion);
    const shownOlder = expanded.has(detector) ? older : [];
    return [
      { summary: newest, olderVersions: older.length, isOlder: false },
      ...shownOlder.map(row => ({ summary: row, olderVersions: 0, isOlder: true })),
    ];
  });
}

function Figure({
  value,
  note,
  testId,
  status,
}: {
  value: ReactNode;
  note?: string;
  testId?: string;
  status?: string;
}) {
  return (
    <Stack>
      <Box component="span" data-testid={testId} data-status={status}>
        {value}
      </Box>
      {note && (
        <Typography level="body-xs" sx={{ color: 'admin.inkMuted', whiteSpace: 'normal' }}>
          {note}
        </Typography>
      )}
    </Stack>
  );
}

const READINESS_NOTE = {
  collecting: (remaining: number) => `${remaining.toLocaleString()} more verdicts needed`,
  below_bar: () => 'Too many wrong flags',
  ready: () => 'Bar met',
} as const;

function BarProgress({
  row,
  bar,
  label,
  testId,
}: {
  row: SummaryRow;
  bar: ShadowDetectionBar;
  label: string;
  testId: string;
}) {
  const { status, conclusive } = shadowDetectionReadiness(row, bar);
  const { minConclusive } = bar;
  return (
    <Stack gap={0.5}>
      <Figure
        testId={testId}
        status={status}
        value={`${Math.min(conclusive, minConclusive).toLocaleString()} / ${minConclusive.toLocaleString()}`}
      />
      <LinearProgress
        determinate
        value={Math.min(100, (conclusive / minConclusive) * 100)}
        color="neutral"
        aria-label={label}
        sx={{ '--LinearProgress-thickness': '4px' }}
      />
      <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
        {READINESS_NOTE[status](Math.max(0, minConclusive - conclusive))}
      </Typography>
    </Stack>
  );
}

/**
 * Reviewed and "Right when it flags" count only admin verdicts on records that would have acted, with
 * every record of a review-only detector, or of one measured with no action
 * (MEASURED_NO_ACTION_SHADOW_DETECTORS), counted as if it would have (see
 * shadowDetectionRepository.summarize); `noAction` records are listed only, and automation verdicts are
 * counted apart.
 */
const accuracyColumns = (
  expanded: ReadonlySet<string>,
  onToggle: (detector: string) => void
): DataColumn<AccuracyRow>[] => [
  {
    id: 'detector',
    label: 'Detector',
    help: <TermHelp term="policy" />,
    wrap: true,
    width: '11rem',
    render: ({ summary, olderVersions, isOlder }) => (
      <Stack alignItems="flex-start" sx={{ pl: isOlder ? 2 : 0 }}>
        <Typography level={isOlder ? 'body-sm' : 'title-sm'} sx={{ color: isOlder ? 'admin.inkMuted' : 'admin.ink' }}>
          {DETECTOR_LABELS[summary.detector]}
        </Typography>
        <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
          Rules version {summary.policyVersion}
        </Typography>
        {olderVersions > 0 && (
          <Link
            component="button"
            level="body-xs"
            aria-expanded={expanded.has(summary.detector)}
            onClick={() => onToggle(summary.detector)}
            data-testid={`shadow-detection-older-versions-${summary.detector}`}
          >
            {expanded.has(summary.detector) ? 'Hide older versions' : `Show older versions (${olderVersions})`}
          </Link>
        )}
      </Stack>
    ),
  },
  {
    id: 'flagged',
    label: 'Flagged',
    help: <TermHelp term="recorded" />,
    numeric: true,
    width: '6.5rem',
    render: ({ summary }) => (
      <Figure
        value={summary.recorded.toLocaleString()}
        note={summary.noAction > 0 ? `${summary.noAction.toLocaleString()} logged only` : undefined}
      />
    ),
  },
  {
    id: 'reviewed',
    label: 'Reviewed',
    help: <TermHelp term="graded" />,
    numeric: true,
    width: '7.25rem',
    render: row => {
      const { summary } = row;
      const reviewed = clearVerdicts(summary) + summary.insufficientEvidence;
      const waiting = summary.recorded - summary.noAction - reviewed - summary.automated;
      return (
        <Figure
          testId={`${rowTestId(row)}-graded`}
          value={reviewed.toLocaleString()}
          note={`${waiting.toLocaleString()} waiting`}
        />
      );
    },
  },
  {
    id: 'automated',
    label: 'Closed automatically',
    help: <TermHelp term="automated" />,
    numeric: true,
    wrapHeader: true,
    width: '7.5rem',
    render: row => <Figure testId={`${rowTestId(row)}-automated`} value={row.summary.automated.toLocaleString()} />,
  },
  {
    id: 'precision',
    label: 'Right when it flags',
    help: <TermHelp term="precision" />,
    numeric: true,
    wrapHeader: true,
    width: '8.5rem',
    render: row => {
      const precision = shadowDetectionPrecision(row.summary);
      return (
        <Figure
          testId={`${rowTestId(row)}-precision`}
          value={precision === null ? <Dash /> : `${Math.round(precision * 100)}%`}
          note={
            precision === null
              ? 'No clear verdicts yet'
              : `of ${clearVerdicts(row.summary).toLocaleString()} clear verdicts`
          }
        />
      );
    },
  },
  {
    id: 'wrongFlags',
    label: 'Wrong flags',
    help: <TermHelp term="falsePositives" />,
    numeric: true,
    wrapHeader: true,
    width: '8.5rem',
    render: ({ summary }) => (
      <Figure
        value={(summary.legitimateHuman + summary.legitimateAutomation).toLocaleString()}
        note={`${summary.legitimateHuman.toLocaleString()} human, ${summary.legitimateAutomation.toLocaleString()} automation`}
      />
    ),
  },
  {
    id: 'reversibleBar',
    label: 'Ready for temporary limits?',
    help: <TermHelp term="reversibleTierBar" />,
    wrap: true,
    wrapHeader: true,
    width: '8.75rem',
    // Review-only detectors are skipped by the temporary limits too; the next column says so once.
    render: row =>
      isReviewOnlyCompletionDetector(row.summary.detector) ? (
        <Dash />
      ) : (
        <BarProgress
          row={row.summary}
          bar={REVERSIBLE_TIER_ENFORCE_BAR}
          label="Clear verdicts toward temporary limits"
          testId={`${rowTestId(row)}-reversible-bar`}
        />
      ),
  },
  {
    id: 'enforceBar',
    label: 'Ready for automatic suspension?',
    help: <TermHelp term="enforceBar" />,
    wrap: true,
    wrapHeader: true,
    width: '8.75rem',
    render: row =>
      isReviewOnlyCompletionDetector(row.summary.detector) ? (
        <Figure
          testId={`${rowTestId(row)}-enforce-bar`}
          status="review_only"
          value="Review only"
          note="This detector can never act on its own"
        />
      ) : (
        <BarProgress
          row={row.summary}
          bar={SHADOW_DETECTION_ENFORCE_BAR}
          label="Clear verdicts toward automatic suspension"
          testId={`${rowTestId(row)}-enforce-bar`}
        />
      ),
  },
];

type DetectorAccuracyTableProps = {
  summary: readonly SummaryRow[];
  loading: boolean;
  error?: string;
  onRetry: () => void;
  empty: ReactNode;
};

export function DetectorAccuracyTable({ summary, loading, error, onRetry, empty }: DetectorAccuracyTableProps) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const toggle = (detector: string) =>
    setExpanded(current => {
      const next = new Set(current);
      if (!next.delete(detector)) next.add(detector);
      return next;
    });
  return (
    <SectionCard
      title="Detectors"
      help={
        <AnalyticsTermHelp
          term="these figures"
          description={PRECISION_NOTE}
          testId="shadow-detection-precision-note"
          maxWidth={420}
        />
      }
      body="custom"
      data-testid="shadow-detection-summary"
    >
      <DataTable
        label="Detector accuracy"
        rows={accuracyRows(summary, expanded)}
        columns={accuracyColumns(expanded, toggle)}
        getRowId={rowTestId}
        rowTestId={rowTestId}
        loading={loading}
        error={error}
        onRetry={onRetry}
        empty={empty}
        pagination={false}
        minWidth="67rem"
        maxHeight="none"
        framed={false}
      />
    </SectionCard>
  );
}
