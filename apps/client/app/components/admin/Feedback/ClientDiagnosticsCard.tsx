import { Stack, Typography } from '@mui/joy';
import type { FeedbackDiagnosticEntry, FeedbackDiagnosticKind } from '@bike4mind/common';
import { SectionCard } from '../shared';

const KIND_LABELS: Record<FeedbackDiagnosticKind, string> = {
  console_error: 'Console error',
  unhandled_rejection: 'Unhandled rejection',
  failed_request: 'Failed request',
  app_error: 'App error',
  context: 'Context',
};

function describeEntry(entry: FeedbackDiagnosticEntry): string {
  const request = [
    entry.method,
    entry.route,
    entry.status ? `-> ${entry.status}` : '',
    entry.requestId ? `(request ${entry.requestId})` : '',
  ]
    .filter(Boolean)
    .join(' ');
  return [entry.message, request].filter(Boolean).join(' - ');
}

/**
 * What the reporter's client had recorded when the report was written: its context, then problems
 * newest first. Renders nothing for a report with no buffer, so older rows and other producers look
 * as they did.
 */
const ClientDiagnosticsCard = ({ diagnostics }: { diagnostics?: FeedbackDiagnosticEntry[] }) => {
  if (!diagnostics || diagnostics.length === 0) return null;
  const entries = [
    ...diagnostics.filter(entry => entry.kind === 'context'),
    ...diagnostics.filter(entry => entry.kind !== 'context').sort((a, b) => b.at - a.at),
  ];

  return (
    <SectionCard title="Client diagnostics" body="custom" data-testid="feedback-detail-diagnostics">
      <Stack gap={0.75} sx={{ px: 2, pb: 2 }}>
        {entries.map((entry, index) => (
          <Stack key={`${entry.at}-${index}`} data-testid="feedback-detail-diagnostic-entry">
            <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
              {KIND_LABELS[entry.kind]} - {new Date(entry.at).toLocaleTimeString()}
            </Typography>
            <Typography level="body-sm" sx={{ fontFamily: 'monospace', overflowWrap: 'anywhere' }}>
              {describeEntry(entry)}
            </Typography>
          </Stack>
        ))}
      </Stack>
    </SectionCard>
  );
};

export default ClientDiagnosticsCard;
