import React, { useId, useState } from 'react';

import { useUserSettings } from '@client/app/contexts/UserSettingsContext';
import { toast } from 'sonner';

import {
  DialogContent,
  DialogTitle,
  Button,
  Modal,
  ModalDialog,
  Typography,
  Textarea,
  Tooltip,
  Stack,
  IconButton,
  Box,
  Link as JoyLink,
} from '@mui/joy';
import { createFeedbackOnServer } from '@client/app/utils/feedbackAPICalls';
import { buildFeedbackClientContext } from '@client/app/utils/feedbackClientContext';
import { FeedbackStatus, feedbackDeliveryFailed } from '@bike4mind/common';
import { useUser } from '@client/app/contexts/UserContext';
import { useSessions } from '@client/app/contexts/SessionsContext';
import { useQueryClient } from '@tanstack/react-query';
import { isOptimisticId } from '@client/app/utils/llm';
import { latestQuestId, type CachedQuestPages } from '@client/app/utils/latestQuestId';
import CloseIcon from '@mui/icons-material/Close';
import SettingsIcon from '@mui/icons-material/Settings';

import { useTheme } from '@mui/joy/styles';
import { useLogEvent } from '../hooks/data/analytics';
import { FeedbackEvents } from '@bike4mind/common';
import useGetLogo from '../hooks/useGetLogo';
import { APP_NAME } from '@client/config/general';
import { useFileBrowser } from '@client/app/components/Files/fileBrowserStore';
import { openHelpCenter } from '@client/app/hooks/useHelpPanel';

// Internal discriminant only (never displayed); the displayed brand is APP_NAME.
enum ProductType {
  Bike4Mind = 'default',
}

export const HelpModal: React.FC = () => {
  const currentUser = useUser(s => s.currentUser);
  const userId = currentUser?.id;
  const logEvent = useLogEvent();
  const { settings, updatePreferences } = useUserSettings();
  const { currentSessionId } = useSessions();
  const queryClient = useQueryClient();
  const [feedbackContent, setFeedbackContent] = useState<string>('');
  const [feedbackError, setFeedbackError] = useState(false);
  const feedbackLabelId = useId();
  const feedbackErrorId = useId();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const theme = useTheme();
  const [productType] = useState<ProductType>(ProductType.Bike4Mind);
  const [productTitle] = useState<string>(APP_NAME);
  const logoUrl = useGetLogo();
  const setFileBrowserOpen = useFileBrowser(s => s.setOpen);

  // Function that matches the signature expected by the `onClose` prop of Modal
  const handleClose = (
    event: {}, // unused; accepted to match the onClose signature
    reason: 'backdropClick' | 'escapeKeyDown' | 'closeClick'
  ) => {
    if (reason && reason !== 'backdropClick' && reason !== 'escapeKeyDown') {
      return;
    }
    toggleShowHelp();
  };

  const toggleShowHelp = (callback?: () => void) => {
    const showHelp = !settings.showHelp;
    if (showHelp && callback) {
      callback();
    }
    updatePreferences({ showHelp });
  };

  const closeHelp = () => updatePreferences({ showHelp: false });

  const openFilesManager = () => {
    closeHelp();
    setFileBrowserOpen(true);
  };

  const openHelp = () => {
    closeHelp();
    openHelpCenter();
  };

  /**
   * The session (and its latest turn) the reporter was looking at when they wrote this, so the
   * record can be joined to what it is actually about. Both are untrusted claims: the create
   * handler re-reads and ownership-checks them, so an omitted or stale one just yields a
   * product-level report rather than an error. Read straight from the quest cache instead of
   * subscribing to the query - this modal is mounted app-wide and must not fetch on its own.
   */
  const sessionContext = (): { sessionId?: string; questId?: string } => {
    if (!currentSessionId || isOptimisticId(currentSessionId)) return {};
    const questId = latestQuestId(queryClient.getQueryData<CachedQuestPages>(['quests', 'session', currentSessionId]));
    return { sessionId: currentSessionId, ...(questId ? { questId } : {}) };
  };

  const handleSubmitFeedback = async () => {
    if (isSubmitting) return;
    if (!feedbackContent.trim()) {
      setFeedbackError(true);
      return;
    }
    setIsSubmitting(true);
    try {
      const feedbackCreated = await createFeedbackOnServer({
        userId: userId,
        username: currentUser?.username ?? 'Unknown',
        userEmail: currentUser?.email ?? 'Unknown',
        tags: ['feedback', 'cs'],
        content: feedbackContent,
        status: FeedbackStatus.New,
        clientContext: buildFeedbackClientContext(),
        ...sessionContext(),
      });

      // Close only once the outcome is known, so a rejection's error toast (in the catch
      // below) still applies to a modal the user can see closing, not one already gone.
      toggleShowHelp();

      // feedbackDeliveryFailed, not `delivered === false`: a channel that was deliberately
      // skipped (switched off, no recipients, a non-production stage nobody opted in) is not a
      // failure to tell the user about, and on staging it is every send. A rolling deploy can
      // also answer from an instance predating the field entirely - the helper reads that as no
      // bad news, the pre-fix default.
      // contentStored false (with non-empty submitted text - this modal never sends an empty
      // one) means the text-sibling write itself failed server-side: the report exists, but the
      // words the user typed are gone, which is worth telling them rather than a plain success.
      const deliveryFailed = feedbackDeliveryFailed(feedbackCreated.delivery);
      if (feedbackCreated.contentStored === false) {
        toast.warning('Your feedback was received, but we could not save the message text - please try again.');
      } else if (feedbackCreated.contentTruncated && deliveryFailed) {
        toast.warning(
          'Your feedback was saved (trimmed a bit), but we could not notify the team - please ping support if it is urgent.'
        );
      } else if (feedbackCreated.contentTruncated) {
        toast.warning('Your feedback was saved, but it was long enough that we had to trim it a bit.');
      } else if (deliveryFailed) {
        toast.warning('Saved your feedback, but we could not notify the team - please ping support if it is urgent.');
      } else {
        toast.success('Thank you! Your feedback has been submitted.');
      }

      // Never log the verbatim report text: CounterLog (where this analytics event lands)
      // carries no TTL of its own, and doing so would defeat the 90-day retention the
      // FeedbackText split otherwise enforces.
      logEvent.mutate({
        type: FeedbackEvents.FEEDBACK_SENT,
        metadata: { id: feedbackCreated.id },
      });

      setFeedbackContent('');
    } catch (error) {
      console.error('Failed to submit feedback:', error);
      toast.error('Could not submit your feedback. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  };
  // The modal stays mounted while hidden, so drop a stale error before the next open.
  if (!settings.showHelp && feedbackError) setFeedbackError(false);
  if (!settings.showHelp) return null;

  const renderContent = () => {
    switch (productType) {
      case ProductType.Bike4Mind:
        return (
          <>
            Beta users, please enjoy experimenting{productTitle ? ` with ${productTitle}` : ''}!
            <ul>
              <li>Chat with leading AI models from OpenAI, Anthropic, Google, xAI and more</li>
              <li>Try the voice to text and dictate your prompts</li>
              <li>
                Upload your files - Add your own PDF, TXT, CSV, and JSON data sources in the{' '}
                <JoyLink
                  component="button"
                  type="button"
                  data-testid="help-modal-files-link"
                  onClick={openFilesManager}
                >
                  Files Manager
                </JoyLink>
                .
              </li>
              <li>
                Experiment with all of the LLM settings such as temperature, presence penalty and frequency penalty
              </li>
            </ul>
            <div style={{ display: 'flex', alignItems: 'center' }}>
              <div style={{ marginRight: '10px' }}>For a deep dive, visit the</div>
              <Button variant="outlined" data-testid="help-modal-help-center-btn" onClick={openHelp}>
                Help Center
              </Button>
            </div>
          </>
        );
      default:
        return null;
    }
  };

  return (
    <Modal open={settings.showHelp} onClose={handleClose}>
      <ModalDialog
        sx={theme => ({
          width: '90vh',
          color: theme.palette.feedback,
          [theme.breakpoints.down('lg')]: {
            width: '100vw',
          },
        })}
      >
        <DialogContent>
          {/* The title shrinks and wraps (minWidth 0) so the fixed-size logo and buttons never push
              the row wider than the dialog on a phone-width screen. One title fits both openers (Send
              Feedback and the Settings help toggle): showHelp is a persisted preference, so a dialog
              restored after a reload has no record of which one opened it. */}
          <Stack direction="row" alignItems="flex-start" spacing={2} sx={{ mb: 2 }}>
            <img src={logoUrl} alt={`${theme.branding.name} logo`} height={40} style={{ flexShrink: 0 }} />

            <DialogTitle
              level="h4"
              data-testid="help-modal-title"
              sx={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere', alignSelf: 'center', color: 'text.primary' }}
            >
              Help &amp; Feedback
            </DialogTitle>
            <Stack direction="row" spacing={1} sx={{ flexShrink: 0 }}>
              <Tooltip title="Settings">
                <IconButton
                  data-testid="help-modal-settings-btn"
                  aria-label="Settings"
                  variant="outlined"
                  size="sm"
                  onClick={closeHelp}
                >
                  <SettingsIcon />
                </IconButton>
              </Tooltip>
              <IconButton
                data-testid="help-modal-close-btn"
                aria-label="Close"
                variant="outlined"
                size="sm"
                onClick={() => toggleShowHelp()}
              >
                <CloseIcon />
              </IconButton>
            </Stack>
          </Stack>
          {renderContent()}
        </DialogContent>

        <Typography id={feedbackLabelId} level="body-sm" mt="20px">
          Bug Reports, Questions and Feedback:
        </Typography>

        <Box display="flex" flexDirection="column" alignItems="flex-end">
          <Textarea
            data-testid="help-modal-feedback-textarea"
            minRows={8}
            value={feedbackContent}
            onChange={e => {
              setFeedbackContent(e.target.value);
              setFeedbackError(false);
            }}
            error={feedbackError}
            slotProps={{
              textarea: {
                'aria-labelledby': feedbackLabelId,
                ...(feedbackError ? { 'aria-invalid': true, 'aria-describedby': feedbackErrorId } : {}),
              },
            }}
            sx={theme => ({ width: '100%', mt: 1, color: theme.palette.feedback.border })}
          />
          {feedbackError && (
            <Typography
              id={feedbackErrorId}
              data-testid="help-modal-feedback-error"
              role="alert"
              level="body-sm"
              color="danger"
              sx={{ alignSelf: 'flex-start', mt: 0.5 }}
            >
              Please describe your feedback before sending.
            </Typography>
          )}
          <Button
            data-testid="help-modal-feedback-submit-btn"
            sx={{
              mt: 2,
              backgroundColor: 'green',
              color: 'white',
              '&:hover': {
                backgroundColor: 'darkgreen',
              },
            }}
            onClick={handleSubmitFeedback}
            disabled={isSubmitting}
          >
            Send Feedback
          </Button>
        </Box>
      </ModalDialog>
    </Modal>
  );
};

export default HelpModal;
