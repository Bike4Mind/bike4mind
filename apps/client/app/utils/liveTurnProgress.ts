import type { LiveTurnProgress } from '@bike4mind/common';
import type { IChatCompletion } from '@client/app/hooks/useSubscribeChatCompletion';
import { isThinkingSilently, namesNoOtherWork } from './silentThinking';
import { findToolDisplayLabel } from './toolMapping';

export const RUNNING_STATUS = 'Running...';

/** Identifies the work in progress. A stall is left out: it is the same work, gone silent. */
const workKey = (progress: LiveTurnProgress | undefined): string => {
  const { phase = 'preparing', tools, readingResults = false } = progress ?? {};
  return JSON.stringify([phase, tools?.running, tools?.name, readingResults]);
};

/**
 * Progress state after one frame. The server names a step once and never says when it is over, so
 * the step counts as passed when the work moves on in a frame that names no new one.
 */
export function nextTurnProgress(
  prev: Pick<IChatCompletion, 'turnProgress' | 'passedStatus' | 'statusMessage'> & { quest?: { id?: string } },
  frame: { questId?: string; isComplete: boolean; statusMessage?: string | null; turnProgress?: LiveTurnProgress }
): Pick<IChatCompletion, 'turnProgress' | 'passedStatus'> {
  if (frame.isComplete) return { turnProgress: undefined, passedStatus: undefined };
  const before = prev.quest?.id === frame.questId ? prev.turnProgress : undefined;
  const turnProgress = frame.turnProgress ?? before;
  if (frame.statusMessage) return { turnProgress, passedStatus: undefined };
  const movedOn = workKey(turnProgress) !== workKey(before);
  return { turnProgress, passedStatus: movedOn ? prev.statusMessage : prev.passedStatus };
}

function describeWork({ phase, tools, readingResults }: LiveTurnProgress): string {
  if (tools && tools.running > 1) return `Running ${tools.running} tools`;
  if (tools) {
    const label = tools.name && findToolDisplayLabel(tools.name);
    return label ? `Using ${label}` : 'Running a tool';
  }
  if (readingResults) return 'Reading the results';
  switch (phase) {
    case 'preparing':
      return 'Getting ready';
    case 'waiting_for_model':
      return 'Waiting for the model';
    case 'thinking':
      return 'Thinking';
    case 'writing':
      return 'Writing';
    case 'tool_call':
      return 'Running a tool';
    case 'finishing':
      return 'Finishing up';
  }
}

export type ReplyStatusLine = {
  status: string | null;
  /** The model has shown nothing yet, so a long wait should explain itself. */
  thinkingSilently: boolean;
  stalled?: LiveTurnProgress['stalled'];
};

/** What the status line under a running reply says. */
export function describeReplyStatus(
  turn: Parameters<typeof isThinkingSilently>[0],
  chatCompletion: Pick<IChatCompletion, 'statusMessage' | 'turnProgress' | 'passedStatus' | 'stopped'>
): ReplyStatusLine {
  const { statusMessage, turnProgress, passedStatus, stopped } = chatCompletion;
  // A Stop in progress owns the line until the turn ends.
  if (!turnProgress || stopped || turn.status !== 'running') {
    return {
      status: statusMessage || (turn.status === 'running' ? RUNNING_STATUS : null),
      thinkingSilently: !stopped && isThinkingSilently(turn, statusMessage),
    };
  }
  if (turnProgress.stalled) {
    return { status: 'The model stopped responding', thinkingSilently: false, stalled: turnProgress.stalled };
  }
  const hasPassed = !!passedStatus && passedStatus === statusMessage;
  // One tool's own message cannot speak for several: it may announce that it finished while the rest run.
  const runsSeveralTools = (turnProgress.tools?.running ?? 0) > 1;
  const namesNoStep = namesNoOtherWork(statusMessage) || statusMessage === RUNNING_STATUS;
  const namedStep = hasPassed || runsSeveralTools || namesNoStep ? null : statusMessage;
  const awaitsModel = turnProgress.phase === 'waiting_for_model' || turnProgress.phase === 'thinking';
  return {
    status: namedStep || describeWork(turnProgress),
    thinkingSilently: awaitsModel && isThinkingSilently(turn, namedStep),
  };
}
