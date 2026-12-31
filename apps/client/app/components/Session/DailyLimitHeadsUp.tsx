import { useEffect, useMemo, useState } from 'react';
import { Box, Typography } from '@mui/joy';
import type { ModelInfo } from '@bike4mind/common';
import { useDailyAllowance } from '@client/app/stores/useDailyAllowance';
import { useDailyLimitSwitch } from '@client/app/stores/useDailyLimitSwitch';
import { estimateAnswerCount, modelCreditEstimate, type ModelCreditEstimate } from '@client/app/utils/creditEstimate';
import { trackUpsell } from '@client/app/utils/funnelEvents';
import { ComposerNote } from './ComposerNote';
import { CREDIT_OFFER_SURFACES, CreditOfferActions, useCreditOfferAccount } from './CreditOfferActions';
import { dismissDailyLimitHeadsUp, isDailyLimitHeadsUpDismissed } from './dailyLimitHeadsUpDismissal';

const TRIGGER = 'limit_near';
const MAX_ANSWERS_LEFT = 3;

/**
 * Answers today's allowance still covers, or null when there is nothing to warn about: more than a few left, none
 * left, or a balance that runs out first (the credit notices cover that).
 */
export function dailyAnswersLeft(
  remainingBeforeTurn: number,
  estimate: ModelCreditEstimate,
  balance: number
): number | null {
  const { answer, admissionCredits } = estimate;
  if (!answer || admissionCredits === null) return null;
  // The server measures the allowance before the turn it reports on, so that turn's typical cost comes off first.
  const remaining = remainingBeforeTurn - answer.creditsPerAnswer;
  if (remaining <= 0) return null;
  // The cap admits a turn while any allowance is left, so a part-answer still starts one more.
  const answers = Math.max(1, estimateAnswerCount(remaining, answer.creditsPerAnswer));
  if (answers > MAX_ANSWERS_LEFT) return null;
  return estimateAnswerCount(balance, answer.creditsPerAnswer, admissionCredits) < answers ? null : answers;
}

interface DailyLimitHeadsUpProps {
  userId: string | undefined;
  sessionId: string | null | undefined;
  selectedModelId: string;
  models: readonly ModelInfo[] | undefined;
  credits: number;
  /** As AffordableModelOffer receives them, so the two never show together. */
  inputTokens: number;
  selectedMaxTokens: number;
  thinking?: { enabled?: boolean; budget_tokens?: number };
}

/** Tells a free account it is close to today's limit on the selected model, before the limit moves or stops the chat. */
export const DailyLimitHeadsUp = ({
  userId,
  sessionId,
  selectedModelId,
  models,
  credits,
  inputTokens,
  selectedMaxTokens,
  thinking,
}: DailyLimitHeadsUpProps) => {
  const allowance = useDailyAllowance(s => s.current);
  const clear = useDailyAllowance(s => s.clear);
  const switchNoticeShown = useDailyLimitSwitch(
    s => s.current?.sessionId === sessionId && s.current?.to === selectedModelId
  );
  const [dismissedFor, setDismissedFor] = useState<string | null>(null);

  const resetAt = allowance?.resetAt;
  useEffect(() => {
    if (resetAt === undefined) return;
    const timer = setTimeout(clear, Math.max(0, resetAt - Date.now()));
    return () => clearTimeout(timer);
  }, [resetAt, clear]);

  const applies =
    !!allowance && allowance.userId === userId && allowance.modelId === selectedModelId && !switchNoticeShown;
  const estimate = useMemo(() => {
    const selected = applies ? models?.find(model => model.id === selectedModelId) : undefined;
    return selected ? modelCreditEstimate(selected, inputTokens, selectedMaxTokens, thinking) : null;
  }, [applies, models, selectedModelId, inputTokens, selectedMaxTokens, thinking]);

  if (!applies || !userId || !estimate?.answer) return null;
  const answers = dailyAnswersLeft(allowance.remainingCredits, estimate, credits);
  if (answers === null) return null;

  const dismissKey = `${userId}:${allowance.resetAt}`;
  if (dismissedFor === dismissKey || isDailyLimitHeadsUpDismissed(userId, allowance.resetAt)) return null;

  return (
    <HeadsUpNote
      answers={answers}
      modelName={estimate.answer.modelName}
      onDismiss={() => {
        dismissDailyLimitHeadsUp(userId, allowance.resetAt);
        setDismissedFor(dismissKey);
      }}
    />
  );
};

/** Separate so the subscription lookups run only once a note is due. */
function HeadsUpNote({ answers, modelName, onDismiss }: { answers: number; modelName: string; onDismiss: () => void }) {
  const account = useCreditOfferAccount();
  if (account.kind !== 'unsubscribed') return null;

  const surface = CREDIT_OFFER_SURFACES.dailyLimitHeadsUp;
  return (
    <ComposerNote
      data-testid="daily-limit-heads-up"
      dismissTestId="daily-limit-heads-up-dismiss"
      dismissLabel="Dismiss daily limit notice"
      onDismiss={() => {
        trackUpsell('dismiss', { surface, trigger: TRIGGER });
        onDismiss();
      }}
    >
      <Typography level="title-sm">
        About {answers} free {answers === 1 ? 'answer' : 'answers'} left today on {modelName}
      </Typography>
      <Typography level="body-sm">
        Your free limit resets at midnight UTC. Pro removes the daily limit. Long chats, files and tools use more.
      </Typography>
      <Box sx={{ mt: 1 }}>
        <CreditOfferActions moment="low" trigger={TRIGGER} surface={surface} />
      </Box>
    </ComposerNote>
  );
}
