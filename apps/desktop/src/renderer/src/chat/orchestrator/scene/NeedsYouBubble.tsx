import { useState } from 'react';
import Box from '@mui/joy/Box';
import type { ChatApprovalAnswer } from '@shared/chat';
import { pendingCallsIn } from '@shared/needsYou';
import type { TaskDecisionAnswer } from '@shared/orchestration';
import { hostChat } from '../../../host/hostChat';
import { refreshKeyOf, useSessionMessages } from '../AgentPeekDrawer';
import type { AgentView } from '../roster';
import { type BubblePlan, planForCall, planForQuestion } from './bubbleAnswer';
import type { DialogueLook } from './dialogueTokens';
import { ASK_STATE_LABEL, type AskOutcome } from './sceneAsk';

const PROMPT_MAX = 70;

const truncate = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}\u2026` : text);

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The plan for one agent: a worker decision wins, then the first call parked at the approval gate. A
 * Presenter mode copy only offers Open: its question is a placeholder and its parked call is in a transcript.
 */
function usePlan(agent: AgentView): BubblePlan {
  const { messages } = useSessionMessages(agent.id, refreshKeyOf(agent), false, !agent.redacted);
  if (agent.redacted) return { kind: 'open' };
  if (agent.decision) {
    return planForQuestion(agent.decision.question, { via: 'decision', decisionId: agent.decision.id });
  }
  return planForCall(pendingCallsIn(messages)[0]);
}

/** The approval or decision a plan answers; Open answers nothing. */
function waitIdOf(plan: BubblePlan): string | undefined {
  if (plan.kind === 'approve') return plan.approvalId;
  if (plan.kind === 'choose') return plan.target.via === 'decision' ? plan.target.decisionId : plan.target.approvalId;
  return undefined;
}

// Pixel-sign buttons, drawn in the bubble's own ink so they read as part of it.
const bubbleButtons = ({ bubble }: DialogueLook) => {
  const buttonSx = {
    font: 'inherit',
    fontSize: '0.92em',
    lineHeight: 1.2,
    px: '0.55em',
    py: '0.2em',
    border: `2px solid ${bubble.border}`,
    borderRadius: '4px',
    cursor: 'pointer',
    bgcolor: bubble.fill,
    color: bubble.ink,
    '&:hover': { bgcolor: bubble.hover },
    '&:focus-visible': { outline: `2px solid ${bubble.border}`, outlineOffset: 2 },
    '&:disabled': { opacity: 0.5, cursor: 'default' },
  } as const;
  const primarySx = {
    ...buttonSx,
    bgcolor: bubble.border,
    color: '#f5c542',
    '&:hover': { bgcolor: bubble.strong },
  } as const;
  return { buttonSx, primarySx };
};

/**
 * The zone's "needs you" bubble with the focused agent's answer in it: Approve / Deny for a call at
 * the approval gate, one button per option for a short single-choice question, and Open for the
 * rest. Answers go through the same `respondToApproval` / `answerTaskDecision` calls as the peek
 * drawer and NeedsYouCard, so main settles the wait once and the card, the dock badge and the
 * notifications all clear with it (main/attention/needsYouMonitor.ts). Never offers "always allow".
 */
export function NeedsYouBubble({
  look,
  waiting,
  nameOf,
  onOpen,
  testId,
}: {
  look: DialogueLook;
  /** The zone's waiting agents, left to right. */
  waiting: readonly AgentView[];
  nameOf(agent: AgentView): string;
  /** Open the full card for this agent (the peek drawer). */
  onOpen(id: string): void;
  testId: string;
}) {
  const { buttonSx } = bubbleButtons(look);
  const [focusedId, setFocusedId] = useState<string | undefined>(undefined);
  const index = Math.max(
    0,
    waiting.findIndex(agent => agent.id === focusedId)
  );
  const agent = waiting[index];
  const label = waiting.length === 1 ? 'Needs you!' : `Needs you! \u00d7${waiting.length}`;
  return (
    <Box
      data-testid={testId}
      role="group"
      aria-label={`${nameOf(agent)} needs you`}
      sx={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: '0.3em',
        maxWidth: 'min(42cqw, 320px)',
        px: '0.6em',
        py: '0.35em',
        borderRadius: '6px',
        border: `2px solid ${look.bubble.border}`,
        bgcolor: '#f5c542',
        color: look.bubble.ink,
        fontSize: 'clamp(10px, 2.2cqh, 14px)',
        lineHeight: 1.2,
        pointerEvents: 'auto',
      }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: '0.4em', fontWeight: 700, whiteSpace: 'nowrap' }}>
        <span data-testid={`${testId}-label`}>{label}</span>
        {waiting.length > 1 && (
          <Box
            component="button"
            type="button"
            aria-label="Next waiting agent"
            data-testid={`${testId}-next`}
            onClick={() => setFocusedId(waiting[(index + 1) % waiting.length].id)}
            sx={buttonSx}
          >
            {'\u25b8'}
          </Box>
        )}
      </Box>
      {/* Keyed on the agent so a half-sent answer never carries over to the next one in the cycle. */}
      <AgentAnswer
        key={agent.id}
        look={look}
        agent={agent}
        name={nameOf(agent)}
        named={waiting.length > 1}
        onOpen={onOpen}
        testId={testId}
      />
    </Box>
  );
}

function AgentAnswer({
  look,
  agent,
  name,
  named,
  onOpen,
  testId,
}: {
  look: DialogueLook;
  agent: AgentView;
  name: string;
  /** Several agents share the bubble, so say which one this answer goes to. */
  named: boolean;
  onOpen(id: string): void;
  testId: string;
}) {
  const { buttonSx, primarySx } = bubbleButtons(look);
  const plan = usePlan(agent);
  // Ids of the waits already answered (or in flight). One agent can hold several waits at once, so
  // this is per wait, not a single flag: the next wait stays answerable, and the one just answered
  // stays disabled while the session snapshot catches up.
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  // How this bubble's last answer went, until the agent moves on and the bubble goes with it.
  const [outcome, setOutcome] = useState<{ waitId: string; state: AskOutcome } | undefined>(undefined);
  const waitId = waitIdOf(plan);
  const sending = waitId !== undefined && answered.has(waitId);

  const send = async (answeredId: string, state: AskOutcome, request: () => Promise<unknown>) => {
    setAnswered(previous => new Set(previous).add(answeredId));
    setError(null);
    try {
      await request();
      setOutcome({ waitId: answeredId, state });
    } catch (caught) {
      setError(errorText(caught));
      setAnswered(previous => {
        const next = new Set(previous);
        next.delete(answeredId);
        return next;
      });
    }
  };
  const respond = (approvalId: string, answer: ChatApprovalAnswer) =>
    void send(approvalId, answer.decision === 'deny' ? 'denied' : answer.answers ? 'answered' : 'approved', () =>
      hostChat.respondToApproval(agent.id, approvalId, answer)
    );
  const decide = (decisionId: string, answer: TaskDecisionAnswer) =>
    void send(decisionId, 'answered', () => hostChat.answerTaskDecision(agent.id, decisionId, answer));
  const state = outcome && outcome.waitId === waitId ? outcome.state : 'waiting';

  const prompt = plan.kind === 'approve' ? plan.summary : plan.prompt;
  const open = (
    <Box
      component="button"
      type="button"
      onClick={() => onOpen(agent.id)}
      data-testid={`${testId}-open`}
      sx={plan.kind === 'open' ? primarySx : buttonSx}
    >
      Open
    </Box>
  );

  return (
    <>
      {(named || prompt) && (
        <Box
          data-testid={`${testId}-prompt`}
          title={prompt}
          sx={{ fontWeight: 500, textAlign: 'center', overflowWrap: 'anywhere' }}
        >
          {named && <strong>{`${name}: `}</strong>}
          {prompt && truncate(prompt, PROMPT_MAX)}
        </Box>
      )}
      {plan.kind !== 'open' && (
        <Box data-testid={`${testId}-state`} data-ask-state={state} sx={{ fontSize: '0.9em', fontWeight: 600 }}>
          {ASK_STATE_LABEL[state]}
        </Box>
      )}
      {error && (
        <Box data-testid={`${testId}-error`} role="alert" sx={{ fontWeight: 500, color: '#7a1010' }}>
          {truncate(error, PROMPT_MAX)}
        </Box>
      )}
      <Box
        data-testid={`${testId}-actions`}
        data-plan={plan.kind}
        // An agent driving this app with app_click / app_press asks its own user before answering
        // this (main/chat/app/appPageScripts.ts INSPECT_REF); this is the request it quotes.
        data-agent-approval={plan.kind === 'open' ? undefined : `${name}: ${prompt ?? ''}`.slice(0, 600)}
        sx={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: '0.3em' }}
      >
        {plan.kind === 'approve' && (
          <>
            <Box
              component="button"
              type="button"
              disabled={sending}
              onClick={() => respond(plan.approvalId, { decision: plan.chatLabel ? 'always' : 'once' })}
              data-testid={`${testId}-approve`}
              sx={primarySx}
            >
              {plan.chatLabel ?? 'Allow once'}
            </Box>
            {plan.chatLabel && (
              <Box
                component="button"
                type="button"
                disabled={sending}
                onClick={() => respond(plan.approvalId, { decision: 'once' })}
                data-testid={`${testId}-approve-once`}
                sx={buttonSx}
              >
                Allow once
              </Box>
            )}
            <Box
              component="button"
              type="button"
              disabled={sending}
              onClick={() => respond(plan.approvalId, { decision: 'deny' })}
              data-testid={`${testId}-deny`}
              sx={buttonSx}
            >
              Deny
            </Box>
          </>
        )}
        {plan.kind === 'choose' &&
          plan.options.map((option, optionIndex) => {
            const target = plan.target;
            const answers = [{ selected: [option.label] }];
            return (
              <Box
                key={option.label}
                component="button"
                type="button"
                disabled={sending}
                title={option.recommended ? 'Recommended' : undefined}
                onClick={() =>
                  target.via === 'decision'
                    ? decide(target.decisionId, { status: 'answered', answers })
                    : respond(target.approvalId, { decision: 'once', answers })
                }
                data-testid={`${testId}-option-${optionIndex}`}
                sx={option.recommended ? primarySx : buttonSx}
              >
                {option.face}
              </Box>
            );
          })}
        {open}
      </Box>
    </>
  );
}
