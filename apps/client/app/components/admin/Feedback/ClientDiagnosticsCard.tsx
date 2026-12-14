import { Stack, Typography } from '@mui/joy';
import type { FeedbackDiagnosticEntry, FeedbackDiagnosticKind } from '@bike4mind/common';
import { SectionCard } from '../shared';

const KIND_LABELS: Record<FeedbackDiagnosticKind, string> = {
  console_error: 'Console error',
  unhandled_rejection: 'Unhandled rejection',
  failed_request: 'Failed request',
};

function describeEntry(entry: FeedbackDiagnosticEntry): string {
  if (entry.kind !== 'failed_request') return entry.message ?? '';
  const request = [entry.method, entry.route].filter(Boolean).join(' ');
  const status = entry.status ? ` -> ${entry.status}` : '';
  const requestId = entry.requestId ? ` (request ${entry.requestId})` : '';
  return `${request}${status}${requestId}`;
}

/**
 * What the reporter's browser had recorded when the report was written, newest first. Renders
 * nothing for a report with no buffer, so older rows and other producers look as they did.
 */
const ClientDiagnosticsCard = ({ diagnostics }: { diagnostics?: FeedbackDiagnosticEntry[] }) => {
  if (!diagnostics || diagnostics.length === 0) return null;
  const newestFirst = [...diagnostics].sort((a, b) => b.at - a.at);

  return (
    <SectionCard title="Client diagnostics" body="custom" data-testid="feedback-detail-diagnostics">
      <Stack gap={0.75} sx={{ px: 2, pb: 2 }}>
        {newestFirst.map((entry, index) => (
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
