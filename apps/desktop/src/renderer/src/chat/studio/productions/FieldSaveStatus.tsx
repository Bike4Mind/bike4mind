import type { ReactNode } from 'react';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import { studioColor, studioMicroLabelSx, studioPanelSx } from '../design/studioTokens';
import type { FieldSaveStatus as Status } from './useFieldAutosave';

const LABEL: Record<Exclude<Status['kind'], 'error'>, string> = {
  saved: 'Saved',
  pending: 'Unsaved changes',
  saving: 'Saving...',
};

export function FieldSaveStatus({ status, testId }: { status: Status; testId: string }) {
  return (
    <Typography
      level="body-xs"
      sx={{ ml: 'auto', color: status.kind === 'error' ? studioColor('danger') : studioColor('text-muted') }}
      data-testid={testId}
      data-status={status.kind}
    >
      {status.kind === 'error' ? `Not saved: ${status.message}` : LABEL[status.kind]}
    </Typography>
  );
}

/** A planning panel: its label, its quiet save line, then its fields. */
export function PlanningSection({
  label,
  status,
  testId,
  children,
}: {
  label: string;
  status: Status;
  testId: string;
  children: ReactNode;
}) {
  return (
    <Stack spacing={1.25} sx={{ ...studioPanelSx, p: 2 }} data-testid={testId} aria-label={label}>
      <Stack direction="row" alignItems="center" spacing={1}>
        <Typography sx={studioMicroLabelSx}>{label}</Typography>
        <FieldSaveStatus status={status} testId={`${testId}-save-status`} />
      </Stack>
      {children}
    </Stack>
  );
}

export function FieldLabel({ htmlFor, children }: { htmlFor?: string; children: ReactNode }) {
  return (
    <Typography
      component="label"
      htmlFor={htmlFor}
      level="body-xs"
      sx={{ fontWeight: 600, color: studioColor('text-secondary') }}
    >
      {children}
    </Typography>
  );
}
