import { useState } from 'react';
import { Drawer, IconButton, Sheet, Stack, Typography } from '@mui/joy';
import CloseIcon from '@mui/icons-material/Close';
import {
  useStatusComponentDetail,
  useStatusProbe,
  type StatusComponentRow,
  type StatusProbeResultRow,
} from '@client/app/hooks/data/adminStatusPage';
import { DATETIME_COLUMN_WIDTH, DataTable, SectionCard, StatSparkline, StatusChip, type DataColumn } from '../shared';
import { STATE_LABELS, STATE_TONES, formatStamp, relativeTime } from './statusPageModel';

const RESULT_COLUMNS: readonly DataColumn<StatusProbeResultRow>[] = [
  { id: 'when', label: 'When', width: DATETIME_COLUMN_WIDTH, render: result => formatStamp(result.at) },
  { id: 'outcome', label: 'Outcome', width: '7rem', render: result => result.outcome },
  {
    id: 'latency',
    label: 'Latency',
    numeric: true,
    width: '6rem',
    render: result => (result.latencyMs === undefined ? '-' : `${result.latencyMs} ms`),
  },
  { id: 'errorClass', label: 'Error class', width: '9rem', render: result => result.errorClass ?? '-' },
  { id: 'detail', label: 'Detail', wrap: true, render: result => result.errorDetail ?? '-' },
];

function ProbeResults({ probeKey }: { probeKey: string }) {
  const probe = useStatusProbe(probeKey);
  const latencies = [...(probe.data?.results ?? [])]
    .filter(result => typeof result.latencyMs === 'number')
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .map(result => result.latencyMs as number);
  return (
    <Stack>
      {latencies.length > 1 && (
        <Stack gap={0.5} sx={{ px: 2, py: 1.5 }} data-testid="status-probe-latency">
          <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
            Latency of the last {latencies.length} probes, {Math.min(...latencies)} to {Math.max(...latencies)} ms
          </Typography>
          <StatSparkline values={latencies} label={`Latency of the last ${latencies.length} probes`} />
        </Stack>
      )}
      <DataTable
        label={`Recent results for ${probeKey}`}
        testId={`status-probe-results-${probeKey}`}
        rows={probe.data?.results ?? []}
        columns={RESULT_COLUMNS}
        getRowId={result => `${result.probeKey}-${result.at}`}
        loading={probe.isLoading}
        error={probe.isError ? 'Could not load probe results.' : undefined}
        onRetry={() => void probe.refetch()}
        empty={<Typography level="body-sm">No recent results.</Typography>}
        pagination={false}
        framed={false}
        minWidth="40rem"
      />
    </Stack>
  );
}

/** Probe history, active overrides and corrections for one component. */
export function ProbeHistoryDrawer({ component, onClose }: { component: StatusComponentRow; onClose: () => void }) {
  const detail = useStatusComponentDetail(component.publicSlug);
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const probes = detail.data?.probes ?? component.probes;
  const probeKey = selected ?? probes[0]?.probeKey;

  return (
    <Drawer anchor="right" open onClose={onClose} size="lg" data-testid="status-component-drawer">
      <Sheet sx={{ p: 3, height: '100%', overflow: 'auto' }}>
        <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 2 }}>
          <Typography level="title-lg" component="h2">
            {component.name}
          </Typography>
          <IconButton onClick={onClose} aria-label="Close" data-testid="status-component-drawer-close">
            <CloseIcon />
          </IconButton>
        </Stack>
        <Stack gap={2}>
          <SectionCard title="Probes" body="custom" data-testid="status-drawer-probes">
            {probes.length === 0 ? (
              <Typography level="body-sm" sx={{ color: 'admin.inkMuted', p: 2 }}>
                This component has no probe of its own.
              </Typography>
            ) : (
              <Stack gap={0.5} sx={{ p: 2 }}>
                {probes.map(probe => (
                  <Stack
                    key={probe.probeKey}
                    direction="row"
                    gap={1}
                    alignItems="center"
                    flexWrap="wrap"
                    component="button"
                    type="button"
                    aria-pressed={probe.probeKey === probeKey}
                    onClick={() => setSelected(probe.probeKey)}
                    data-testid={`status-probe-${probe.probeKey}`}
                    sx={{
                      border: 0,
                      p: 1,
                      borderRadius: 'sm',
                      textAlign: 'left',
                      cursor: 'pointer',
                      bgcolor: probe.probeKey === probeKey ? 'admin.hover' : 'transparent',
                      color: 'admin.ink',
                    }}
                  >
                    <Typography level="body-sm" sx={{ fontFamily: 'monospace' }}>
                      {probe.probeKey}
                    </Typography>
                    <StatusChip tone={STATE_TONES[probe.state]} label={STATE_LABELS[probe.state]} dot />
                    <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
                      {probe.fails} failing, {probe.passes} passing, last result {relativeTime(probe.lastResultAt)}
                      {probe.lastErrorClass ? `, ${probe.lastErrorClass}` : ''}
                    </Typography>
                  </Stack>
                ))}
              </Stack>
            )}
          </SectionCard>
          {probeKey && (
            <SectionCard title="Recent results" body="custom">
              <ProbeResults probeKey={probeKey} />
            </SectionCard>
          )}
          {component.hysteresis && (
            <Typography level="body-sm" data-testid="status-drawer-hysteresis">
              Shows down after {component.hysteresis.fail} failures and recovers after {component.hysteresis.recover}{' '}
              passes.
            </Typography>
          )}
          {detail.data && detail.data.overrides.length > 0 && (
            <SectionCard title="Pins and suppressions" body="custom" data-testid="status-drawer-overrides">
              <Stack gap={0.75} sx={{ p: 2 }}>
                {detail.data.overrides.map(override => (
                  <Typography key={`${override.from}-${override.kind}`} level="body-sm">
                    {override.kind === 'pin' && override.state
                      ? `Pinned to ${STATE_LABELS[override.state]}`
                      : 'Suppressed'}
                    {', '}
                    {formatStamp(override.from)} to {formatStamp(override.clearedAt ?? override.to)}
                    {override.clearedAt ? ' (cleared)' : ''}: {override.reason}
                  </Typography>
                ))}
              </Stack>
            </SectionCard>
          )}
          {detail.data && detail.data.corrections.length > 0 && (
            <SectionCard title="History corrections" body="custom" data-testid="status-drawer-corrections">
              <Stack gap={0.75} sx={{ p: 2 }}>
                {detail.data.corrections.map(correction => (
                  <Typography key={`${correction.from}-${correction.to}`} level="body-sm">
                    {formatStamp(correction.from)} to {formatStamp(correction.to)} as {correction.treatAs}:{' '}
                    {correction.reason}
                  </Typography>
                ))}
              </Stack>
            </SectionCard>
          )}
        </Stack>
      </Sheet>
    </Drawer>
  );
}
