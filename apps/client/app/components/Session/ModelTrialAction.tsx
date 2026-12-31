import { useEffect, useState } from 'react';
import { Box, Button, Typography } from '@mui/joy';
import AutoAwesomeIcon from '@mui/icons-material/AutoAwesome';
import { useQueryClient } from '@tanstack/react-query';
import type { IChatHistoryItem } from '@bike4mind/common';
import { useSelectedAccount } from '@client/app/components/Credits/selectedAccountStore';
import { useLLM } from '@client/app/contexts/LLMContext';
import { useUser } from '@client/app/contexts/UserContext';
import { MODEL_TRIAL_QUERY_KEY, useModelTrialOffer } from '@client/app/hooks/data/modelTrial';
import { trackUpsell } from '@client/app/utils/funnelEvents';
import { startsWithKnownCommand } from '@client/app/utils/commands';
import type { SendMessageOptions } from '@client/app/utils/llm';

/** GA4 `surface` id; stable, it is a report dimension. */
export const MODEL_TRIAL_SURFACE = 'model_free_try';

type ModelTrialActionProps = {
  messageData: IChatHistoryItem;
  onSendMessage: (messageData: Partial<IChatHistoryItem>, options: SendMessageOptions) => Promise<void>;
};

/**
 * Under the latest reply: asks the same question again on a model the plan does not include, as a new turn. The
 * reply above stays and the picker keeps the user's model. Renders nothing unless the server offers a try.
 * The caller shows it only on a finished, saved, writable last turn.
 */
export function ModelTrialAction({ messageData, onSendMessage }: ModelTrialActionProps) {
  const queryClient = useQueryClient();
  const { currentUser } = useUser();
  const selectedAccount = useSelectedAccount(state => state.selectedAccount);
  const researchMode = useLLM(state => state.researchMode?.enabled === true);
  const [sending, setSending] = useState(false);

  const prompt = messageData.prompt?.trim();
  const answersInText = messageData.type !== 'error' && !messageData.images?.length && !messageData.videos?.length;
  const personal = !selectedAccount || selectedAccount.personal;
  const eligible =
    Boolean(currentUser && !currentUser.isAdmin && prompt && !startsWithKnownCommand(prompt)) &&
    answersInText &&
    personal &&
    !researchMode;
  const offer = useModelTrialOffer(eligible);
  // Offering the model that just answered would only repeat it.
  const shown = offer && messageData.promptMeta?.model?.name !== offer.modelId ? offer : null;
  const visible = shown !== null;

  useEffect(() => {
    if (visible) trackUpsell('impression', { surface: MODEL_TRIAL_SURFACE });
  }, [visible]);

  if (!shown) return null;

  const handleTry = async () => {
    trackUpsell('click', { surface: MODEL_TRIAL_SURFACE });
    setSending(true);
    try {
      await onSendMessage({ ...messageData, id: undefined }, { modelTrial: { modelId: shown.modelId } });
    } catch {
      // handleLLMCommand has already shown why.
    } finally {
      setSending(false);
      void queryClient.invalidateQueries({ queryKey: MODEL_TRIAL_QUERY_KEY });
    }
  };

  return (
    <Box
      data-testid="model-trial-action"
      sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', columnGap: 1.5, rowGap: 0.5 }}
    >
      <Button
        data-testid="model-trial-try-btn"
        size="sm"
        variant="outlined"
        color="primary"
        startDecorator={<AutoAwesomeIcon sx={{ fontSize: 16 }} />}
        disabled={sending}
        onClick={() => void handleTry()}
      >
        Try with {shown.modelName}
      </Button>
      <Typography level="body-xs" textColor="text.secondary" data-testid="model-trial-remaining">
        {shown.remaining === 1 ? '1 free try left' : `${shown.remaining} free tries left`}
      </Typography>
    </Box>
  );
}
