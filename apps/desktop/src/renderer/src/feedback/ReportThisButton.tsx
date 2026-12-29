import { useEffect } from 'react';
import Button from '@mui/joy/Button';
import { FeedbackType } from '@bike4mind/common';
import type { ReportedErrorSource } from '@shared/feedback';
import { WarningIcon } from '../chat/icons';
import { openFeedback } from './feedbackStore';

/**
 * Offers to report the error it sits beside, and records that error for any later report. `message`
 * must be the reason alone: never pass text that names a chat.
 */
export function ReportThisButton({ message, source }: { message: string; source: ReportedErrorSource }) {
  useEffect(() => {
    window.b4m?.diagnostics?.reportShown({ kind: 'app_error', message, source });
  }, [message, source]);

  return (
    <Button
      variant="plain"
      size="sm"
      color="danger"
      startDecorator={<WarningIcon />}
      aria-label="Report this error"
      onClick={event => {
        // Several alerts dismiss themselves on a click anywhere in them.
        event.stopPropagation();
        openFeedback({ type: FeedbackType.BUG, error: { kind: 'app_error', message, source } });
      }}
      sx={{ flexShrink: 0, whiteSpace: 'nowrap' }}
      data-testid="report-this-btn"
    >
      Report this
    </Button>
  );
}
