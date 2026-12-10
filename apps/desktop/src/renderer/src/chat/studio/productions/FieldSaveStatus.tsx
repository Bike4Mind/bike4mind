import { useEffect, type ReactNode } from 'react';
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

/** Passes a panel's save state up to the editor header, which shows one status for the whole production. */
export function useReportStatus(status: Status, onStatusChange: ((status: Status) => void) | undefined) {
  // Keyed on the status's content: the object itself is new on every render.
  const { kind } = status;
  const message = status.kind === 'error' ? status.message : '';
  useEffect(() => {
    onStatusChange?.(kind === 'error' ? { kind, message } : { kind });
  }, [kind, message, onStatusChange]);
  useEffect(() => () => onStatusChange?.({ kind: 'saved' }), [onStatusChange]);
}

/** A planning panel: its label, then its fields. Its save state shows in the editor header. */
export function PlanningSection({ label, testId, children }: { label: string; testId: string; children: ReactNode }) {
  return (
    <Stack spacing={1.25} sx={{ ...studioPanelSx, p: 2 }} data-testid={testId} aria-label={label}>
      <Typography sx={studioMicroLabelSx}>{label}</Typography>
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
