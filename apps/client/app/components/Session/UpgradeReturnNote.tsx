import { useEffect, useMemo, useState } from 'react';
import { Box, Button, Typography } from '@mui/joy';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { PAID_PLAN_ENTITLEMENT_KEY, type IChatHistoryItem, type ModelInfo } from '@bike4mind/common';
import { useLLM } from '@client/app/contexts/LLMContext';
import { useUser } from '@client/app/contexts/UserContext';
import { useEntitlements } from '@client/app/hooks/data/entitlements';
import { MODEL_CATALOG_QUERY_KEY } from '@client/app/hooks/data/useModelInfo';
import useChatActions from '@client/app/hooks/useChatActions';
import { useChatInput } from '@client/app/hooks/useChatInput';
import { useUpgradeReturnNote } from '@client/app/stores/useUpgradeReturnNote';
import { formatCreditAmount } from '@client/app/utils/formatCredits';
import { updateSessionToServer } from '@client/app/utils/sessionsAPICalls';
import { ComposerNote } from './ComposerNote';
import { SECONDARY_CREDIT_BUTTON_PROPS } from './SessionCreditsButtons';

/** The plan is granted by Stripe's webhook, which can land after the buyer does. */
export const PLAN_POLL_MS = 3_000;
export const PLAN_POLL_LIMIT_MS = 60_000;

/**
 * The prompt a rerun would resend: this user's latest answered text turn. Null when that turn carried files or
 * images, since a resend would leave them out.
 */
export function rerunnablePrompt(history: readonly IChatHistoryItem[], userId: string): string | null {
  const last = history.reduce<IChatHistoryItem | null>(
    (latest, item) =>
      item.prompt?.trim() && (!latest || new Date(item.timestamp) > new Date(latest.timestamp)) ? item : latest,
    null
  );
  if (!last || last.type !== 'message') return null;
  const senderId = last.promptMeta?.session?.userId;
  if (senderId !== userId || last.status === 'running' || last.status === 'stopped') return null;
  if (!last.reply?.trim() && !last.replies?.some(reply => reply.trim())) return null;
  if (last.fabFileIds?.length || last.images?.length || last.videos?.length || last.agentIds?.length) return null;
  return last.prompt;
}

interface UpgradeReturnNoteProps {
  sessionId: string | null | undefined;
  /** The chat's document has loaded, so its pinned model can no longer replace the one selected here. */
  sessionReady: boolean;
  selectedModelId: string;
  accessibleModels: readonly Pick<ModelInfo, 'id' | 'name'>[];
  models: readonly ModelInfo[] | undefined;
  history: readonly IChatHistoryItem[];
  /** False while the chat cannot switch models or send. */
  canSwitchModel: boolean;
  canSend: boolean;
}

/**
 * Welcomes a buyer back to the chat they upgraded from: moves it to the model they clicked once the plan allows it,
 * and offers to ask their last question again. The rerun is a new turn, so the first answer stays.
 */
export const UpgradeReturnNote = (props: UpgradeReturnNoteProps) => {
  const current = useUpgradeReturnNote(s => s.current);
  const userId = useUser(s => s.currentUser?.id);
  if (!current || current.userId !== userId) return null;
  if (current.model && current.model.sessionId !== (props.sessionId ?? null)) return null;
  return <ActiveNote key={current.checkoutSessionId} current={current} {...props} />;
};

type Notice = NonNullable<ReturnType<typeof useUpgradeReturnNote.getState>['current']>;

const ActiveNote = ({
  current,
  sessionId,
  sessionReady,
  selectedModelId,
  accessibleModels,
  models,
  history,
  canSwitchModel,
  canSend,
}: UpgradeReturnNoteProps & { current: Notice }) => {
  const markModelApplied = useUpgradeReturnNote(s => s.markModelApplied);
  const clear = useUpgradeReturnNote(s => s.clear);
  const sendPrompt = useChatActions(s => s.sendPrompt);
  // Every send empties the composer, so a rerun would erase a message still being written.
  const hasDraft = useChatInput(s => s.chatInputValue !== '');
  const queryClient = useQueryClient();
  const [pollExpired, setPollExpired] = useState(false);

  const planActive = useEntitlements().data?.includes(PAID_PLAN_ENTITLEMENT_KEY) ?? false;
  const target = canSwitchModel ? current.model : null;
  const checkoutSessionId = current.checkoutSessionId;
  const targetId = target?.id;
  const targetOpen = !!targetId && accessibleModels.some(model => model.id === targetId);
  const isSettled = planActive && (!target || targetOpen);

  // Entitlements are pushed when the webhook lands, but the model list is not and stays fresh for an hour.
  useEffect(() => {
    if (isSettled || pollExpired) return;
    const refresh = () => {
      void queryClient.invalidateQueries({ queryKey: ['entitlements'] });
      void queryClient.invalidateQueries({ queryKey: MODEL_CATALOG_QUERY_KEY });
    };
    const timer = setInterval(refresh, PLAN_POLL_MS);
    const limit = setTimeout(() => setPollExpired(true), PLAN_POLL_LIMIT_MS);
    return () => {
      clearInterval(timer);
      clearTimeout(limit);
    };
  }, [isSettled, pollExpired, queryClient]);

  useEffect(() => {
    if (!planActive) return;
    void queryClient.invalidateQueries({ queryKey: MODEL_CATALOG_QUERY_KEY });
  }, [planActive, queryClient]);

  useEffect(() => {
    if (!planActive || !targetId || !targetOpen || !sessionReady || current.modelApplied) return;
    // Deferred past this commit, so the session's own model hydration cannot run after it and win.
    const timer = setTimeout(() => {
      if (
        useUser.getState().currentUser?.id !== current.userId ||
        useUpgradeReturnNote.getState().current?.checkoutSessionId !== checkoutSessionId
      )
        return;
      useLLM.getState().selectSessionModel(
        targetId,
        models?.find(model => model.id === targetId)
      );
      markModelApplied(checkoutSessionId);
      if (!sessionId) return;
      void updateSessionToServer({ id: sessionId, lastUsedModel: targetId }).catch(() => {
        toast.error('Could not save the model change to this chat. The active model still changed.');
      });
    }, 0);
    return () => clearTimeout(timer);
  }, [
    planActive,
    targetId,
    targetOpen,
    sessionReady,
    current.modelApplied,
    current.userId,
    models,
    sessionId,
    markModelApplied,
    checkoutSessionId,
  ]);

  const isOnTarget = planActive && targetOpen && !!target && current.modelApplied && selectedModelId === target.id;
  const prompt = useMemo(
    () =>
      isOnTarget && sessionId && sessionReady && canSend && !hasDraft
        ? rerunnablePrompt(
            history.filter(item => item.sessionId === sessionId),
            current.userId
          )
        : null,
    [isOnTarget, sessionId, sessionReady, canSend, hasDraft, history, current.userId]
  );

  const rerun = async () => {
    if (!prompt || !sendPrompt || useChatInput.getState().chatInputValue !== '') return;
    const { claimReplay, finishReplay } = useUpgradeReturnNote.getState();
    if (!claimReplay(checkoutSessionId)) return;
    try {
      const accepted = await sendPrompt(prompt, { respectBlockedState: true });
      finishReplay(checkoutSessionId, accepted);
    } catch (error) {
      // If acceptance is unknown, a second click could dispatch the same message twice.
      console.error('Could not confirm the upgrade replay:', error);
      toast.error('Could not confirm the rerun. Check this chat before sending again.');
      finishReplay(checkoutSessionId, true);
    }
  };

  const creditsLine = current.credits ? `${formatCreditAmount(current.credits)} credits included.` : null;
  const modelLine = !isSettled
    ? pollExpired
      ? 'Your plan is taking longer than usual to start. The models open in the model picker once it does.'
      : target
        ? `Setting up your plan. This chat moves to ${target.name} when it is ready.`
        : 'Setting up your plan.'
    : isOnTarget
      ? `This chat now uses ${target.name}.`
      : target && !current.modelApplied
        ? null
        : 'The models included with your plan are open in the model picker.';

  return (
    <ComposerNote
      data-testid="upgrade-return-note"
      dismissTestId="upgrade-return-dismiss"
      dismissLabel="Dismiss upgrade notice"
      onDismiss={clear}
    >
      <Typography level="title-sm">
        {current.planName ? `You're on ${current.planName}` : 'Your payment went through'}
      </Typography>
      <Typography level="body-sm" role="status">
        {[creditsLine, modelLine].filter(Boolean).join(' ')}
      </Typography>
      {prompt && target && (
        <Box sx={{ mt: 1 }} data-testid="upgrade-return-rerun">
          <Typography level="body-sm">
            Ask your last question again with {target.name}? Your first answer stays in the chat.
          </Typography>
          <Box sx={{ mt: 1, display: 'flex', gap: 1, flexWrap: 'wrap' }}>
            <Button
              onClick={() => void rerun()}
              loading={current.replayPending}
              data-testid="upgrade-return-rerun-btn"
              sx={{ borderRadius: '6px' }}
            >
              Rerun with {target.name}
            </Button>
            <Button onClick={clear} data-testid="upgrade-return-keep-btn" {...SECONDARY_CREDIT_BUTTON_PROPS}>
              Keep chatting
            </Button>
          </Box>
        </Box>
      )}
    </ComposerNote>
  );
};
