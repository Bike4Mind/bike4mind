import React, { useState } from 'react';
import { Modal, ModalDialog, DialogTitle, Typography, Tooltip, Textarea, Chip, Stack, Button, Box } from '@mui/joy';
import {
  FEEDBACK_BUG_REASONS,
  FEEDBACK_BUG_REASON_LABELS,
  hasBugReportDetail,
  type FeedbackBugReason,
  type FeedbackTurnState,
  type PromptMeta,
} from '@bike4mind/common';

import BugReportIcon from '@mui/icons-material/BugReport';
import ThumbUpIcon from '@mui/icons-material/ThumbUp';
import ThumbDownIcon from '@mui/icons-material/ThumbDown';
import FeedbackIcon from '@mui/icons-material/Feedback';
import { FeedbackType } from '@bike4mind/common';

import { useQueryClient } from '@tanstack/react-query';
import { createFeedbackOnServer } from '@client/app/utils/feedbackAPICalls';
import { buildFeedbackClientContext } from '@client/app/utils/feedbackClientContext';
import { getClientDiagnostics } from '@client/app/utils/clientDiagnostics';
import { tagsForFeedbackType } from '@client/app/utils/feedbackReportTurn';
import { findLatestQuestId } from '@client/app/components/commands/FeedbackCommand';
import { useUser } from '@client/app/contexts/UserContext';
import { useTheme } from '@mui/joy';
import { toast } from 'sonner';

interface BugReportModalProps {
  open: boolean;
  className?: string;
  onClose: () => void;
  promptMeta: PromptMeta | null;
  /** Turn/session pointers, passed explicitly rather than relying solely on the
   *  promptMeta.questId/session.id fallback (absent for e.g. a user-only turn with no reply yet).
   *  Untrusted pointers, not authorization keys - the server re-reads and ownership-checks
   *  whichever is present before either survives onto the saved record (see feedbackContext.ts). */
  sessionId?: string;
  questId?: string;
  /** Set when the reply being reported has no server record (optimistic or failed). Sent in place of `questId`. */
  turnState?: FeedbackTurnState;
  /** Called after a successful submit (regardless of delivery outcome) so the caller can
   *  invalidate its own session-scoped feedback cache and show the "Reported" annotation
   *  immediately, without this modal knowing anything about react-query. */
  onSubmitted?: () => void;
}

const BugReportModal: React.FC<BugReportModalProps> = ({
  open,
  onClose,
  promptMeta,
  sessionId,
  questId,
  turnState,
  onSubmitted,
}) => {
  const [bugReport, setBugReport] = useState('');
  const [bugReason, setBugReason] = useState<FeedbackBugReason | undefined>(undefined);
  const [feedbackType, setFeedbackType] = useState<FeedbackType>(FeedbackType.BUG);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const userContext = useUser();
  const queryClient = useQueryClient();
  const theme = useTheme();
  const handleFeedbackTypeChange = (type: FeedbackType) => {
    setFeedbackType(type);
  };

  const getIconStyle = (type: FeedbackType) => ({
    color: feedbackType === type ? 'white' : 'inherit',
    bgcolor:
      feedbackType === type
        ? type === FeedbackType.BUG
          ? theme.palette.feedback.bug
          : type === FeedbackType.THUMBS_DOWN
            ? theme.palette.feedback.thumbsDown
            : type === FeedbackType.THUMBS_UP
              ? theme.palette.feedback.positive
              : theme.palette.feedback.feedback
        : 'transparent',
    borderRadius: '100%',
    cursor: 'pointer',
    // The glyph stays 20px; phones get a larger padded tap target.
    fontSize: '20px',
    width: { xs: '40px', sm: '36px' },
    height: { xs: '40px', sm: '36px' },
    padding: { xs: '10px', sm: '8px' },
    transition: 'all 0.3s ease',
    '&:hover': {
      bgcolor:
        type === FeedbackType.BUG
          ? theme.palette.feedback.bug
          : type === FeedbackType.THUMBS_DOWN
            ? theme.palette.feedback.thumbsDown
            : type === FeedbackType.THUMBS_UP
              ? theme.palette.feedback.positive
              : theme.palette.feedback.feedback,
      color: 'white',
    },
  });

  const isBug = feedbackType === FeedbackType.BUG;
  const needsDetail = isBug && !hasBugReportDetail({ reason: bugReason, content: bugReport });

  const resetDraft = () => {
    setBugReport('');
    setBugReason(undefined);
    setFeedbackType(FeedbackType.BUG);
  };

  const handleDismiss = () => {
    if (isSubmitting) return;
    resetDraft();
    onClose();
  };

  const handleSubmit = async () => {
    if (isSubmitting || needsDetail) return;
    setIsSubmitting(true);
    try {
      // A report with no message of its own still points at a turn: the newest reply in the
      // notebook, sent as context only so it never claims to be the subject.
      const contextQuestId =
        !questId && !turnState && sessionId ? findLatestQuestId(queryClient, sessionId) : undefined;
      const result = await createFeedbackOnServer({
        userId: userContext?.currentUser?.id ?? 'Unknown',
        username: userContext?.currentUser?.username ?? 'Unknown',
        userEmail: userContext?.currentUser?.email ?? 'Unknown',
        tags: tagsForFeedbackType(feedbackType),
        type: feedbackType,
        content: bugReport,
        promptMeta: promptMeta ?? {},
        sessionId,
        questId,
        contextQuestId,
        turnState,
        ...(isBug ? { bugReason } : {}),
        diagnostics: getClientDiagnostics(),
        clientContext: buildFeedbackClientContext(),
      });
      onClose();
      onSubmitted?.();
      // Optional chaining: a rolling deploy can route this request to a server instance
      // still on the pre-delivery-field handler, where the record saved but `delivery` is
      // absent - fall back to the success toast (the pre-fix default) rather than throwing.
      if (result.delivery?.delivered !== false) {
        toast.success(`${feedbackType} report submitted successfully`);
      } else {
        toast.warning('Saved your report, but we could not notify the team - please ping support if it is urgent.');
      }
      resetDraft();
    } catch (error) {
      console.error('Failed to submit bug report:', error);
      toast.error('Could not submit your report. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Modal open={open} onClose={handleDismiss}>
      <ModalDialog>
        <DialogTitle>Submit Bug & Feedback Report</DialogTitle>
        <Typography level="body-md">Bad AI output?, broken feature, UI issue, or maybe good feedback?</Typography>
        {/* The dialog is capped to the viewport, so on a short screen only this region scrolls and the
            title above and the actions below stay put (min-height: 0 lets a flex child shrink). */}
        <Box
          data-testid="bug-report-modal-scroll-region"
          sx={{
            flex: '1 1 auto',
            minHeight: 0,
            overflowY: 'auto',
            display: 'flex',
            flexDirection: 'column',
            gap: 'inherit',
            // Room for the chips' focus outline, which overflow clipping would otherwise cut off.
            px: 0.5,
            mx: -0.5,
          }}
        >
          <Stack direction="row" justifyContent="start" spacing={1.5}>
            <Tooltip title="Good AI output">
              <ThumbUpIcon
                data-testid="bug-report-modal-thumbs-up"
                sx={getIconStyle(FeedbackType.THUMBS_UP)}
                onClick={() => handleFeedbackTypeChange(FeedbackType.THUMBS_UP)}
              />
            </Tooltip>
            <Tooltip title="Bad AI output">
              <ThumbDownIcon
                data-testid="bug-report-modal-thumbs-down"
                sx={getIconStyle(FeedbackType.THUMBS_DOWN)}
                onClick={() => handleFeedbackTypeChange(FeedbackType.THUMBS_DOWN)}
              />
            </Tooltip>
            <Tooltip title="Bug">
              <BugReportIcon
                data-testid="bug-report-modal-bug"
                sx={getIconStyle(FeedbackType.BUG)}
                onClick={() => handleFeedbackTypeChange(FeedbackType.BUG)}
              />
            </Tooltip>
            <Tooltip title="Feedback">
              <FeedbackIcon
                data-testid="bug-report-modal-feedback"
                sx={getIconStyle(FeedbackType.FEEDBACK)}
                onClick={() => handleFeedbackTypeChange(FeedbackType.FEEDBACK)}
              />
            </Tooltip>
          </Stack>
          {isBug && (
            <Stack
              role="radiogroup"
              aria-label="What went wrong?"
              direction="row"
              flexWrap="wrap"
              useFlexGap
              gap={1}
              sx={{ mt: 2 }}
              data-testid="bug-report-modal-reasons"
            >
              {FEEDBACK_BUG_REASONS.map(reason => (
                <Chip
                  key={reason}
                  role="radio"
                  aria-checked={bugReason === reason}
                  variant={bugReason === reason ? 'solid' : 'outlined'}
                  color={bugReason === reason ? 'primary' : 'neutral'}
                  onClick={() => setBugReason(bugReason === reason ? undefined : reason)}
                  slotProps={{ action: { 'data-testid': `bug-report-modal-reason-${reason}` } }}
                >
                  {FEEDBACK_BUG_REASON_LABELS[reason]}
                </Chip>
              ))}
            </Stack>
          )}
          <Box sx={{ mt: 2 }}>
            <Typography level="body-md">
              Please give us as much information as possible to improve your experience.
            </Typography>
            <Textarea
              slotProps={{ textarea: { 'data-testid': 'bug-report-modal-content-textarea' } }}
              minRows={10}
              value={bugReport || ''}
              onChange={e => setBugReport(e.target.value)}
              sx={{ width: '100%', mt: 1 }}
            />
          </Box>
          <Chip
            color="success"
            data-testid="bug-report-modal-attached-chip"
            // The scroll region is a height-capped flex column; without this the chip shrinks to its min-height and the wrapped label spills out.
            sx={{ maxWidth: '100%', flexShrink: 0, py: 0.5, whiteSpace: 'normal' }}
            slotProps={{ label: { sx: { whiteSpace: 'normal', overflow: 'visible', textOverflow: 'clip' } } }}
          >
            <Typography level="body-md">
              Notebook, ai model, prompt, message and all other relevant information attached:
            </Typography>
          </Chip>
          <Typography level="body-sm" data-testid="bug-report-modal-diagnostics-note">
            Diagnostic details are attached.
          </Typography>
          {needsDetail && (
            <Typography level="body-sm" color="danger" data-testid="bug-report-modal-detail-hint">
              Pick a reason or describe what happened.
            </Typography>
          )}
        </Box>
        <Box sx={{ display: 'flex', gap: 1, justifyContent: 'flex-end', mt: 2, flex: 'none' }}>
          <Button
            data-testid="bug-report-modal-cancel-btn"
            onClick={handleDismiss}
            variant="outlined"
            disabled={isSubmitting}
          >
            Cancel
          </Button>
          <Button
            data-testid="bug-report-modal-submit-btn"
            onClick={handleSubmit}
            variant="solid"
            disabled={isSubmitting || needsDetail}
          >
            Submit
          </Button>
        </Box>
      </ModalDialog>
    </Modal>
  );
};

export default BugReportModal;
