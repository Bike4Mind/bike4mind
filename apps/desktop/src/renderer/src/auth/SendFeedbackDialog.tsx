import { useEffect, useState } from 'react';
import Alert from '@mui/joy/Alert';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Chip from '@mui/joy/Chip';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';
import Radio from '@mui/joy/Radio';
import RadioGroup from '@mui/joy/RadioGroup';
import Stack from '@mui/joy/Stack';
import Textarea from '@mui/joy/Textarea';
import Typography from '@mui/joy/Typography';
import {
  FEEDBACK_BUG_REASON_LABELS,
  FEEDBACK_BUG_REASONS,
  FeedbackType,
  hasBugReportDetail,
  type FeedbackBugReason,
  type FeedbackDiagnosticEntry,
} from '@bike4mind/common';
import type { DesktopFeedbackType } from '@shared/feedback';
import { CheckIcon, ConversationIcon, WarningIcon } from '../chat/icons';
import { DiagnosticsSection } from '../feedback/DiagnosticsSection';
import type { FeedbackRequest } from '../feedback/feedbackStore';

const TYPES: ReadonlyArray<{ value: DesktopFeedbackType; label: string }> = [
  { value: FeedbackType.BUG, label: 'Bug' },
  { value: FeedbackType.FEEDBACK, label: 'General' },
];

export function SendFeedbackDialog({ request, onClose }: { request: FeedbackRequest; onClose: () => void }) {
  const { sessionId, model, error } = request;
  const [type, setType] = useState(request.type);
  const [bugReason, setBugReason] = useState<FeedbackBugReason>();
  const [includeDiagnostics, setIncludeDiagnostics] = useState(true);
  const [entries, setEntries] = useState<readonly FeedbackDiagnosticEntry[]>([]);
  const [content, setContent] = useState('');
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<{ color: 'success' | 'warning' | 'danger'; message: string } | null>(null);
  const submitted = notice?.color !== 'danger' && notice !== null;
  const isBug = type === FeedbackType.BUG;
  const canSend = isBug ? hasBugReportDetail({ reason: bugReason, content }) : content.trim().length > 0;

  // Read once per opening: main sends this very list, so a later error must not change what is shown.
  useEffect(() => {
    let live = true;
    window.b4m.diagnostics.collect({ sessionId, model, reportedError: error }).then(
      collected => live && setEntries(collected),
      () => undefined
    );
    return () => {
      live = false;
    };
  }, [sessionId, model, error]);

  const send = async () => {
    if (!canSend || sending || submitted) return;
    setSending(true);
    setNotice(null);
    try {
      const result = await window.b4m.account.sendFeedback({
        content,
        type,
        bugReason: isBug ? bugReason : undefined,
        includeDiagnostics,
        sessionId,
        model,
        reportedError: error,
      });
      if (result.ok) {
        setNotice({
          color: result.warning ? 'warning' : 'success',
          message: result.warning ?? 'Thank you! Your feedback has been submitted.',
        });
      } else {
        setNotice({ color: 'danger', message: result.error });
      }
    } catch {
      setNotice({ color: 'danger', message: 'Could not submit your feedback. Please try again.' });
    } finally {
      setSending(false);
    }
  };

  return (
    <Modal
      open
      onClose={sending ? undefined : onClose}
      // The toast or notice that opened this stays up, and must not cover it.
      sx={theme => ({ zIndex: theme.zIndex.snackbar + 1 })}
    >
      <ModalDialog
        aria-labelledby="send-feedback-title"
        data-testid="send-feedback-dialog"
        sx={{ width: 'min(480px, calc(100vw - 32px))', p: 0, gap: 0, overflow: 'hidden', borderRadius: 'lg' }}
      >
        {submitted ? (
          <Box sx={{ px: 4, pt: 4, pb: 3, textAlign: 'center' }}>
            <Box
              sx={{
                width: 52,
                height: 52,
                mx: 'auto',
                mb: 2,
                borderRadius: '50%',
                display: 'grid',
                placeItems: 'center',
                bgcolor: notice.color === 'warning' ? 'warning.softBg' : 'success.softBg',
                color: notice.color === 'warning' ? 'warning.600' : 'success.600',
              }}
            >
              {notice.color === 'warning' ? <WarningIcon /> : <CheckIcon />}
            </Box>
            <Typography id="send-feedback-title" level="h3" sx={{ mb: 1 }}>
              {notice.color === 'warning' ? 'Feedback saved' : 'Feedback sent'}
            </Typography>
            <Typography level="body-sm" textColor="text.secondary" data-testid="send-feedback-notice">
              {notice.message}
            </Typography>
            <Button sx={{ mt: 3, minWidth: 120 }} onClick={onClose} data-testid="send-feedback-close-btn">
              Close
            </Button>
          </Box>
        ) : (
          <>
            <Box sx={{ px: 3, pt: 3, pb: 2.5, minHeight: 0, overflowY: 'auto' }}>
              <Box sx={{ display: 'flex', gap: 1.5, alignItems: 'center', mb: 2 }}>
                <Box
                  sx={{
                    width: 40,
                    height: 40,
                    borderRadius: 'md',
                    display: 'grid',
                    placeItems: 'center',
                    bgcolor: 'primary.softBg',
                    color: 'primary.600',
                  }}
                >
                  <ConversationIcon />
                </Box>
                <Typography id="send-feedback-title" level="h3">
                  Send feedback
                </Typography>
              </Box>
              <Typography level="body-sm" textColor="text.secondary" sx={{ mb: 2.5 }}>
                Tell us what could be better, ask a question, or report a bug.
              </Typography>
              <Typography id="send-feedback-type-label" level="title-sm" sx={{ mb: 0.75 }}>
                What is this about?
              </Typography>
              <RadioGroup
                orientation="horizontal"
                aria-labelledby="send-feedback-type-label"
                value={type}
                onChange={event => setType(event.target.value as DesktopFeedbackType)}
                sx={{ gap: 1, mb: 2 }}
                data-testid="send-feedback-type-group"
              >
                {TYPES.map(({ value, label }) => (
                  <Radio
                    key={value}
                    value={value}
                    label={label}
                    size="sm"
                    disableIcon
                    variant={type === value ? 'solid' : 'outlined'}
                    color={type === value ? 'primary' : 'neutral'}
                    sx={{ px: 1.5, py: 0.75, ml: '0 !important' }}
                    slotProps={{ input: { 'data-testid': `send-feedback-type-${value}` } }}
                  />
                ))}
              </RadioGroup>
              {isBug && (
                <Box sx={{ mb: 2 }}>
                  <Typography id="send-feedback-reason-label" level="title-sm" sx={{ mb: 0.75 }}>
                    What went wrong?
                  </Typography>
                  <Stack
                    role="group"
                    aria-labelledby="send-feedback-reason-label"
                    direction="row"
                    flexWrap="wrap"
                    useFlexGap
                    gap={1}
                  >
                    {FEEDBACK_BUG_REASONS.map(reason => (
                      <Chip
                        key={reason}
                        variant={bugReason === reason ? 'solid' : 'outlined'}
                        color={bugReason === reason ? 'primary' : 'neutral'}
                        onClick={() => setBugReason(current => (current === reason ? undefined : reason))}
                        slotProps={{
                          action: {
                            'aria-pressed': bugReason === reason,
                            'data-testid': `send-feedback-reason-${reason}`,
                          },
                        }}
                      >
                        {FEEDBACK_BUG_REASON_LABELS[reason]}
                      </Chip>
                    ))}
                  </Stack>
                </Box>
              )}
              <Typography level="title-sm" component="label" htmlFor="send-feedback-textarea" sx={{ mb: 0.75 }}>
                Your message
              </Typography>
              <Textarea
                autoFocus
                minRows={4}
                value={content}
                placeholder={isBug ? 'What happened? What did you expect?' : "What's on your mind?"}
                onChange={event => setContent(event.target.value)}
                slotProps={{ textarea: { id: 'send-feedback-textarea', 'data-testid': 'send-feedback-textarea' } }}
                sx={{ width: '100%' }}
              />
              <DiagnosticsSection
                included={includeDiagnostics}
                onIncludedChange={setIncludeDiagnostics}
                entries={entries}
                hasReportedError={error !== undefined}
              />
            </Box>
            {/* Outside the scrolling part, so a failed send is seen however far down the form is. */}
            {notice && (
              <Alert
                color="danger"
                variant="soft"
                size="sm"
                sx={{ mx: 3, mb: 1.5, flexShrink: 0 }}
                data-testid="send-feedback-notice"
              >
                {notice.message}
              </Alert>
            )}
            <Box
              sx={{
                px: 3,
                py: 2,
                flexShrink: 0,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'flex-end',
                gap: 1,
                borderTop: '1px solid',
                borderColor: 'divider',
              }}
            >
              <Button
                variant="outlined"
                color="neutral"
                disabled={sending}
                onClick={onClose}
                data-testid="send-feedback-close-btn"
              >
                Cancel
              </Button>
              <Button
                loading={sending}
                disabled={!canSend || sending}
                onClick={() => void send()}
                data-testid="send-feedback-submit-btn"
              >
                Send feedback
              </Button>
            </Box>
          </>
        )}
      </ModalDialog>
    </Modal>
  );
}
