import { Typography } from '@mui/joy';
import type { FieldSaveStatus } from './useFieldAutosave';
import type { TimelineSaveStatus } from './useTimelineAutosave';

export type ProductionSaveStatus = TimelineSaveStatus | FieldSaveStatus;

const PRECEDENCE = ['invalid', 'error', 'saving', 'pending'] as const;

/** One save state for the whole production: a problem first, then work in flight, else saved. */
export const mergeSaveStatus = (statuses: readonly ProductionSaveStatus[]): ProductionSaveStatus => {
  for (const kind of PRECEDENCE) {
    const found = statuses.find(status => status.kind === kind);
    if (found) return found;
  }
  return { kind: 'saved' };
};

const LABEL: Record<Exclude<ProductionSaveStatus['kind'], 'error'>, string> = {
  saved: 'Saved',
  pending: 'Unsaved changes',
  saving: 'Saving...',
  invalid: 'Fix the timeline issues to save',
};

/** The header's single autosave line for the timeline, brief, brand kit and shots together. */
const ProductionSaveStatusText = ({ status }: { status: ProductionSaveStatus }) => {
  const danger = status.kind === 'error' || status.kind === 'invalid';
  const text = status.kind === 'error' ? `Not saved: ${status.message}` : LABEL[status.kind];
  return (
    <Typography
      level="body-xs"
      noWrap
      role="status"
      color={danger ? 'danger' : 'neutral'}
      title={text}
      data-testid="production-save-status"
      data-status={status.kind}
      sx={{ minWidth: 0, flexShrink: 1 }}
    >
      {text}
    </Typography>
  );
};

export default ProductionSaveStatusText;
