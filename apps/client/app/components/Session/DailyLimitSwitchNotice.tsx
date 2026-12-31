import { useEffect } from 'react';
import { Box, Typography } from '@mui/joy';
import type { ModelInfo } from '@bike4mind/common';
import { useLLM } from '@client/app/contexts/LLMContext';
import { useDailyLimitSwitch } from '@client/app/stores/useDailyLimitSwitch';
import { ComposerNote } from './ComposerNote';
import { CREDIT_OFFER_SURFACES, CreditOfferActions } from './CreditOfferActions';

interface DailyLimitSwitchNoticeProps {
  sessionId: string | null | undefined;
  selectedModelId: string;
  models: readonly ModelInfo[] | undefined;
}

/**
 * Moves this chat's model picker to the low-cost model the server switched the turn to, and says why.
 * The pick is session-scoped, so new chats still start on the user's own model.
 */
export const DailyLimitSwitchNotice = ({ sessionId, selectedModelId, models }: DailyLimitSwitchNoticeProps) => {
  const current = useDailyLimitSwitch(s => s.current);
  const markApplied = useDailyLimitSwitch(s => s.markApplied);
  const clear = useDailyLimitSwitch(s => s.clear);
  const active = current && current.sessionId === sessionId ? current : null;

  useEffect(() => {
    if (!active || active.applied || !models) return;
    // A model picked while the send was in flight wins over the switch.
    if (selectedModelId === active.from) {
      useLLM.getState().selectSessionModel(
        active.to,
        models.find(model => model.id === active.to)
      );
    }
    markApplied();
  }, [active, models, selectedModelId, markApplied]);

  if (!active || selectedModelId !== active.to) return null;

  const nameOf = (id: string) => models?.find(model => model.id === id)?.name ?? id;
  const outOfCredits = active.reason === 'out_of_credits';

  return (
    <ComposerNote
      data-testid="daily-limit-switch-notice"
      dismissTestId="daily-limit-switch-dismiss"
      dismissLabel="Dismiss model switch notice"
      onDismiss={clear}
    >
      <Typography level="title-sm">Switched to {nameOf(active.to)}</Typography>
      <Typography level="body-sm">
        {outOfCredits
          ? `You are out of credits, so this chat continues on ${nameOf(active.to)}. Add credits to use ${nameOf(active.from)} again.`
          : `You reached today's free limit for ${nameOf(active.from)}, so this chat continues on ${nameOf(active.to)}. The limit resets at midnight UTC. Pro removes the daily limit.`}
      </Typography>
      <Box sx={{ mt: 1 }}>
        <CreditOfferActions
          moment={outOfCredits ? 'out' : 'low'}
          trigger={outOfCredits ? undefined : 'limit_hit'}
          surface={CREDIT_OFFER_SURFACES.dailyLimitSwitch}
        />
      </Box>
    </ComposerNote>
  );
};
