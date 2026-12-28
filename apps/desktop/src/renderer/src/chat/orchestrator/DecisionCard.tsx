import { useState } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Sheet from '@mui/joy/Sheet';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import { HOST_STOPPED_LABEL, HOST_STOPPED_STOP, SESSION_EXPIRED_STOP, type SendMessageResult } from '@shared/chat';
import { hostChat } from '../../host/hostChat';
import type { ErrorPendingDecision, PendingDecision, StoppedPendingDecision } from '@shared/pendingDecisions';
import { ASK_USER_TOOL_NAME } from '@shared/questions';
import { HeldRelayRow } from '../HeldRelayCard';
import { TaskDecisionCard } from '../TaskDecisionCards';
import { PendingRequests } from './AgentPeekDrawer';
import { foldPath } from './decisionTree';

/** Who asked: the name the stage gives the session, and its chain from the root, e.g. ["Quest", "Ada", "Bo"]. */
export interface DecisionAsker {
  name: string;
  path: readonly string[];
}

export interface DecisionCardProps {
  decision: PendingDecision;
  asker: DecisionAsker;
  /** Show the asking session's details; where a card that collects secrets is answered. */
  onOpenDetails(sessionId: string): void;
  /** A resolve went through or found the decision already gone: refetch, and the card goes with it. */
  onSettled?(): void;
}

export interface DecisionCardOwnProps {
  /** False where the surface already names the session above its cards and opens it from there. */
  showAsker?: boolean;
  /** Answered somewhere else: the body gives way to one muted line until the surface drops the card. */
  answeredElsewhere?: boolean;
  /** The user clicked one of the card's buttons, so the decision going next is their own answer. */
  onActed?(): void;
  /** Main found the decision already settled when the user acted, e.g. a Retry while a turn runs. */
  onStale?(): void;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'Something went wrong';
}

/**
 * Any decision a descendant is waiting on, answerable where it is drawn: the flat Needs-you strip
 * and, inline, the nested Agent view. Every action is the same renderer-only IPC the session's own
 * conversation uses, and each is first-wins in main, so a second surface clicking is a no-op.
 */
export function DecisionCard({
  decision,
  asker,
  onOpenDetails,
  onSettled,
  showAsker = true,
  answeredElsewhere = false,
  onActed,
  onStale,
}: DecisionCardProps & DecisionCardOwnProps) {
  const { sessionId } = decision;
  // An answered approval goes at once, so no empty shell waits on the refetch.
  const [answered, setAnswered] = useState(false);
  if (answered) return null;
  const settleAnswered = () => {
    setAnswered(true);
    onSettled?.();
  };
  return (
    <Stack
      spacing={0.75}
      data-testid="decision-card"
      data-kind={decision.kind}
      data-session-id={sessionId}
      data-decision-id={decision.decisionId}
    >
      {showAsker && (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Typography level="title-sm" noWrap data-testid="decision-card-asker">
              {asker.name}
            </Typography>
            <AskerPath path={asker.path} />
          </Box>
          <Button
            size="sm"
            variant="plain"
            color="neutral"
            onClick={() => onOpenDetails(sessionId)}
            data-testid="decision-card-open-btn"
          >
            Details
          </Button>
        </Box>
      )}
      {answeredElsewhere ? (
        <Sheet
          variant="soft"
          color="neutral"
          sx={{ borderRadius: 'md', px: 1.5, py: 1, display: 'flex', alignItems: 'center', gap: 1 }}
          data-testid="decision-card-answered-elsewhere"
        >
          <Typography level="body-sm" color="success" fontWeight="lg" aria-hidden>
            {'\u2713'}
          </Typography>
          <Typography level="body-sm" textColor="text.secondary">
            Answered elsewhere
          </Typography>
        </Sheet>
      ) : (
        // Capture: the body's buttons live in shared cards (approvals, questions, relays) with no click hook of
        // their own. A link-style button (Review) counts too; its only cost is a silent close.
        <Box
          onClickCapture={event => {
            if (event.target instanceof Element && event.target.closest('button')) onActed?.();
          }}
        >
          <DecisionBody
            decision={decision}
            asker={asker}
            onOpenDetails={onOpenDetails}
            onSettled={onSettled}
            onAnswered={settleAnswered}
            onStale={onStale}
          />
        </Box>
      )}
    </Stack>
  );
}

/** The asker's chain from the root, folded from depth 4 down (foldPath); the full chain is on hover. */
function AskerPath({ path }: { path: readonly string[] }) {
  if (path.length < 2) return null;
  return (
    <Typography
      level="body-xs"
      textColor="text.tertiary"
      noWrap
      title={path.join(' > ')}
      data-testid="decision-card-path"
    >
      {foldPath(path)}
    </Typography>
  );
}

export function DecisionBody({
  decision,
  asker,
  onOpenDetails,
  onSettled,
  onAnswered,
  onStale,
}: DecisionCardProps &
  Pick<DecisionCardOwnProps, 'onStale'> & {
    /** It was answered here: approved or denied for an approval, else answered. */
    onAnswered(outcome: 'approved' | 'denied' | 'answered'): void;
  }) {
  const { sessionId } = decision;
  switch (decision.kind) {
    case 'approval':
      if (decision.collectsSecrets) {
        return (
          <Sheet variant="outlined" color="warning" sx={{ borderRadius: 'md', p: 1.25 }}>
            <Stack spacing={0.75}>
              <Typography level="body-sm">Wants to set up an MCP server. Review it to enter its secrets.</Typography>
              <Box>
                <Button
                  size="sm"
                  variant="solid"
                  color="primary"
                  onClick={() => onOpenDetails(sessionId)}
                  data-testid="decision-card-review-btn"
                >
                  Review
                </Button>
              </Box>
            </Stack>
          </Sheet>
        );
      }
      return (
        <PendingRequests
          sessionId={sessionId}
          calls={[decision.call]}
          onAnswered={answer =>
            onAnswered(
              decision.call.name === ASK_USER_TOOL_NAME
                ? 'answered'
                : answer.decision === 'deny'
                  ? 'denied'
                  : 'approved'
            )
          }
        />
      );
    case 'question':
      return (
        <TaskDecisionCard
          sessionId={sessionId}
          title={asker.name}
          decision={decision.decision}
          onAnswered={() => onAnswered('answered')}
        />
      );
    case 'held-relay':
      return (
        <HeldRelayRow
          held={decision.held}
          onResolve={async (heldId, deliver) => {
            await window.b4m.chat.resolveHeldRelay(sessionId, heldId, deliver);
            onAnswered('answered');
          }}
          onOpenSession={onOpenDetails}
        />
      );
    case 'error':
    case 'stopped':
      return <RerunCard decision={decision} onSettled={onSettled} onStale={onStale} />;
  }
}

/** A failed turn's Retry, or a paused turn's Continue. */
function RerunCard({
  decision,
  onSettled,
  onStale,
}: {
  decision: ErrorPendingDecision | StoppedPendingDecision;
  onSettled?(): void;
  onStale?(): void;
}) {
  const [busy, setBusy] = useState(false);
  const [started, setStarted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const retry = decision.kind === 'error';

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const result: SendMessageResult = retry
        ? await hostChat.regenerateTurn(decision.sessionId)
        : await hostChat.continueTurn(decision.sessionId);
      if (result.ok) setStarted(true);
      // `busy`: a turn is already running, most likely this same click from another surface.
      else if (result.busy) onStale?.();
      else setError(result.error);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(false);
      onSettled?.();
    }
  };

  const label = retry
    ? `The last turn failed: ${decision.error}`
    : decision.stopReason === SESSION_EXPIRED_STOP
      ? 'Paused - sign in again, then continue'
      : decision.stopReason === HOST_STOPPED_STOP
        ? HOST_STOPPED_LABEL
        : 'Paused before finishing its turn';

  return (
    <Sheet variant="outlined" color={retry ? 'danger' : 'warning'} sx={{ borderRadius: 'md', p: 1.25 }}>
      <Stack spacing={0.75}>
        <Typography level="body-sm" data-testid="decision-card-rerun-reason" sx={{ wordBreak: 'break-word' }}>
          {label}
        </Typography>
        {error && (
          <Typography level="body-xs" color="danger" data-testid="decision-card-error">
            {error}
          </Typography>
        )}
        <Box>
          <Button
            size="sm"
            variant="solid"
            color="primary"
            disabled={busy || started}
            onClick={() => void run()}
            data-testid={retry ? 'decision-card-retry-btn' : 'decision-card-continue-btn'}
          >
            {retry ? 'Retry' : 'Continue'}
          </Button>
        </Box>
      </Stack>
    </Sheet>
  );
}
