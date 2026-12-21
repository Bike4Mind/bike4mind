import { FC, ReactNode, useState } from 'react';
import { Box, Button, Card, Chip, IconButton, Stack, Typography } from '@mui/joy';
import ErrorRoundedIcon from '@mui/icons-material/ErrorRounded';
import KeyboardArrowDownIcon from '@mui/icons-material/KeyboardArrowDown';
import KeyboardArrowRightIcon from '@mui/icons-material/KeyboardArrowRight';
import type { QaDayTotal, QaRunSummary } from '@client/app/hooks/data/qaStatus';
import { formatRunDuration, formatTime, triggerLabel } from './format';
import { dayLabel, groupRuns, isFailingRun, localDayKey } from './runGroups';

interface Props {
  runs: QaRunSummary[];
  onOpenRun: (runId: string) => void;
  /** Rendered only while a row is expanded, so it can fetch lazily. */
  renderExpanded: (run: QaRunSummary) => ReactNode;
  hasMore: boolean;
  onLoadMore: () => void;
  /** Whole-range counts per day and suite from the first page; headers fall back to loaded runs without them. */
  dayTotals?: QaDayTotal[];
}

const col = (width: number) => ({ width: { xs: 'auto', sm: width }, flexShrink: 0 });

const RunRow: FC<{ run: QaRunSummary } & Pick<Props, 'onOpenRun' | 'renderExpanded'>> = ({
  run,
  onOpenRun,
  renderExpanded,
}) => {
  const [open, setOpen] = useState(false);
  const { counts } = run;
  const failing = isFailingRun(run);
  return (
    <Box>
      {/* Fixed columns from sm up; on a phone they size to content and the row wraps instead of overlapping. */}
      <Stack
        data-testid="qa-run-row"
        direction="row"
        flexWrap="wrap"
        useFlexGap
        columnGap={1.5}
        rowGap={0.25}
        alignItems="center"
        sx={{ py: 0.5 }}
      >
        {/* Fixed slot so columns line up between failing and passing rows. */}
        <Box sx={{ width: 20, flexShrink: 0, display: 'flex' }}>
          {failing && (
            <ErrorRoundedIcon sx={{ color: 'danger.plainColor' }} fontSize="small" data-testid="qa-run-failed-icon" />
          )}
        </Box>
        <IconButton
          size="sm"
          data-testid="qa-run-expand-btn"
          onClick={() => setOpen(o => !o)}
          aria-label={open ? 'Collapse run' : 'Expand run'}
        >
          {open ? <KeyboardArrowDownIcon /> : <KeyboardArrowRightIcon />}
        </IconButton>
        <Typography level="body-sm" sx={{ ...col(110), fontVariantNumeric: 'tabular-nums' }}>
          {formatTime(run.startedAt)}
        </Typography>
        <Typography level="body-sm" sx={col(120)}>
          {run.suite}
        </Typography>
        <Typography level="body-sm" sx={col(110)}>
          {run.env}
          {run.tenant ? ` (${run.tenant})` : ''}
        </Typography>
        <Typography level="body-sm" data-testid="qa-run-row-trigger" title={run.trigger} sx={col(110)}>
          {triggerLabel(run.trigger)}
        </Typography>
        <Typography
          level="body-sm"
          color={failing ? 'danger' : undefined}
          data-testid="qa-run-counts"
          sx={{ ...col(70), fontVariantNumeric: 'tabular-nums' }}
        >
          {counts.passed}/{counts.ran}
        </Typography>
        {counts.failed > 0 && (
          <Chip size="sm" color="danger" variant="soft">
            {counts.failed} failed
          </Chip>
        )}
        {counts.skipped > 0 && (
          <Chip size="sm" color="neutral" variant="soft" data-testid="qa-run-skipped-chip">
            {counts.skipped} skipped
          </Chip>
        )}
        {/* An infra-error run already says how many ran in its env-down chip. */}
        {counts.notStarted > 0 && run.status !== 'infra-error' && (
          <Chip size="sm" color="warning" variant="soft" data-testid="qa-run-not-started-chip">
            {counts.notStarted} not started
          </Chip>
        )}
        {run.status === 'infra-error' && (
          <Chip size="sm" color="warning" variant="soft" data-testid="qa-run-env-down-chip">
            env down: {counts.ran} of {counts.ran + counts.notStarted} ran
          </Chip>
        )}
        {run.source === 'slack-backfill' && (
          <Chip size="sm" variant="outlined" data-testid="qa-run-slack-chip">
            from Slack
          </Chip>
        )}
        <Typography
          level="body-sm"
          data-testid="qa-run-duration"
          sx={{ ml: 'auto', fontVariantNumeric: 'tabular-nums' }}
        >
          {formatRunDuration(run.durationMs)}
        </Typography>
        <Button size="sm" variant="plain" data-testid="qa-run-open-btn" onClick={() => onOpenRun(run.id)}>
          Open
        </Button>
      </Stack>
      {open && (
        <Box data-testid="qa-run-expanded" sx={{ pl: { xs: 1, sm: 9 }, pb: 1.5 }}>
          {renderExpanded(run)}
        </Box>
      )}
    </Box>
  );
};

interface GroupHeaderProps {
  kind: 'day' | 'suite';
  label: string;
  runCount: number;
  failed: number;
  /** More runs of this group may be on later pages, so the counts are a floor. */
  partial?: boolean;
  open: boolean;
  onToggle: () => void;
}

// Failed chip stays visible while collapsed, so failures are never hidden by grouping.
const GroupHeader: FC<GroupHeaderProps> = ({ kind, label, runCount, failed, partial, open, onToggle }) => (
  <Button
    size="sm"
    variant="plain"
    color="neutral"
    data-testid={`qa-${kind}-toggle-btn`}
    aria-expanded={open}
    onClick={onToggle}
    startDecorator={open ? <KeyboardArrowDownIcon /> : <KeyboardArrowRightIcon />}
    sx={{ justifyContent: 'flex-start', gap: 0.5, px: 0.5 }}
  >
    <Typography component="span" level={kind === 'day' ? 'title-sm' : 'body-sm'} fontWeight="lg">
      {label}
    </Typography>
    <Typography component="span" level="body-xs" data-testid={`qa-${kind}-run-count`} sx={{ ml: 1 }}>
      {runCount}
      {partial ? '+' : ''} {runCount === 1 && !partial ? 'run' : 'runs'}
    </Typography>
    {failed > 0 && (
      <Chip
        component="span"
        size="sm"
        color="danger"
        variant="soft"
        data-testid={`qa-${kind}-failed-chip`}
        sx={{ ml: 1 }}
      >
        {failed}
        {partial ? '+' : ''} failed
      </Chip>
    )}
  </Button>
);

const RunList: FC<Props> = ({ runs, onOpenRun, renderExpanded, hasMore, onLoadMore, dayTotals }) => {
  // User toggles only; anything untouched falls back to its default, so it follows the loaded runs.
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const days = groupRuns(runs);
  const now = new Date();
  const todayKey = localDayKey(now);
  const defaultDayKey = days.some(d => d.key === todayKey) ? todayKey : days[0]?.key;
  const isOpen = (id: string, fallback: boolean) => toggled[id] ?? fallback;
  const toggle = (id: string, fallback: boolean) => setToggled(t => ({ ...t, [id]: !(t[id] ?? fallback) }));
  const totalsByDay = new Map(dayTotals?.map(d => [d.day, d]));
  const lastDayKey = days[days.length - 1]?.key;

  return (
    <Card variant="outlined">
      <Typography level="title-sm">Runs</Typography>
      {days.length === 0 && <Typography level="body-sm">No runs match these filters.</Typography>}
      {days.map(day => {
        const dayId = `day:${day.key}`;
        const dayDefault = day.key === defaultDayKey;
        const dayOpen = isOpen(dayId, dayDefault);
        const total = totalsByDay.get(day.key);
        // Without totals, only the oldest loaded day can continue on the next page.
        const partial = !total && hasMore && day.key === lastDayKey;
        // max() keeps a run ingested after the first page was read from making a header undercount.
        return (
          <Box key={day.key} data-testid="qa-day-group">
            <GroupHeader
              kind="day"
              label={dayLabel(day.date, now)}
              runCount={Math.max(total?.runs ?? 0, day.runCount)}
              failed={Math.max(total?.failed ?? 0, day.failed)}
              partial={partial}
              open={dayOpen}
              onToggle={() => toggle(dayId, dayDefault)}
            />
            {dayOpen &&
              day.suites.map(group => {
                const suiteId = `suite:${day.key}:${group.suite}`;
                const suiteOpen = isOpen(suiteId, true);
                const suiteTotal = total?.suites.find(t => t.suite === group.suite);
                return (
                  <Box key={group.suite} data-testid="qa-suite-group" sx={{ pl: 2 }}>
                    <GroupHeader
                      kind="suite"
                      label={group.suite}
                      runCount={Math.max(suiteTotal?.runs ?? 0, group.runs.length)}
                      failed={Math.max(suiteTotal?.failed ?? 0, group.failed)}
                      partial={partial}
                      open={suiteOpen}
                      onToggle={() => toggle(suiteId, true)}
                    />
                    {suiteOpen && (
                      <Box sx={{ pl: 2 }}>
                        {group.runs.map(run => (
                          <RunRow key={run.id} run={run} onOpenRun={onOpenRun} renderExpanded={renderExpanded} />
                        ))}
                      </Box>
                    )}
                  </Box>
                );
              })}
          </Box>
        );
      })}
      {hasMore && (
        <Button size="sm" variant="outlined" data-testid="qa-runs-more-btn" onClick={onLoadMore}>
          Load more
        </Button>
      )}
    </Card>
  );
};

export default RunList;
