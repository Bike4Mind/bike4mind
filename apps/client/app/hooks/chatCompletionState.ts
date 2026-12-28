import type { IChatHistoryItem, IChatHistoryItemDocument } from '@bike4mind/common';
import { isOptimisticId } from '../utils/llm';
import type { IChatCompletion } from './useSubscribeChatCompletion';

/**
 * Pure transitions for the composer's chat-completion state, kept out of the hooks
 * (useSubscribeChatCompletion, useSendMessage, SessionBottom) so the rules that decide
 * whether Stop shows can be unit tested without a websocket.
 */

export const IDLE_CHAT_COMPLETION: IChatCompletion = {
  quest: undefined,
  completed: true,
  stopped: false,
  statusMessage: undefined,
  turnProgress: undefined,
  passedStatus: undefined,
  rapidReply: undefined,
};

/**
 * statusMessage the send path writes so Stop shows the instant Send is clicked, before the
 * backend's first frame; that frame overwrites it. Load-bearing: the character is U+2026, not
 * three ASCII dots - server statuses ('Cancelling generation...', 'Running...') use ASCII, so
 * the strict-equality rollback below can't clobber a real frame.
 */
export const OPTIMISTIC_GENERATING_STATUS = 'Generating\u2026';

/** A failed send clears its optimistic Stop, unless a real frame has already replaced it. */
export function rollbackOptimisticGenerating(prev: IChatCompletion): IChatCompletion {
  return prev.statusMessage === OPTIMISTIC_GENERATING_STATUS
    ? { ...prev, completed: true, statusMessage: undefined }
    : prev;
}

/** True for any status that ends a quest (done, stopped, or any later addition). */
export function isTerminalQuestStatus(status: string | null | undefined): boolean {
  return !!status && status !== 'running';
}

const isCreatingSession = (sessionId: string | null) => !sessionId || isOptimisticId(sessionId);

/**
 * Whether a streamed frame belongs to the viewed session. While the session id is still
 * null/optimistic the frame carries a session id the view doesn't show yet, so only this tab's
 * own send is accepted: the quest already held, or a frame from `mintedSessionId` - the real
 * session the send created. Session creation always precedes the quest (the server sends
 * session.created before dispatching it), so while `mintingOwnSession` and nothing is recorded
 * no frame can be ours yet and none is accepted. These come from the store because held state
 * (a bare "generating" placeholder) can't say which session a frame should come from. A null view with neither signal (a server-minted session outside /new) keeps the old rule:
 * the first frame while a send is awaiting.
 */
export function shouldAcceptStreamFrame(params: {
  frameSessionId: string | undefined;
  frameQuestId: string | undefined;
  sessionId: string | null;
  pendingSessionId: string | null;
  current: Pick<IChatCompletion, 'completed' | 'quest'>;
  mintingOwnSession?: boolean;
  mintedSessionId?: string | null;
}): boolean {
  const { frameSessionId, frameQuestId, sessionId, pendingSessionId, current, mintingOwnSession, mintedSessionId } =
    params;
  if (!frameSessionId) return false;
  if (frameSessionId === sessionId) return true;
  if (!isCreatingSession(sessionId)) return false;
  if (pendingSessionId && frameSessionId === pendingSessionId) return true;
  if (current.quest?.id) return current.quest.id === frameQuestId;
  if (mintedSessionId) return frameSessionId === mintedSessionId;
  if (mintingOwnSession) return false;
  return !current.completed;
}

/**
 * Rapid-reply acks this tab has requested for a brand-new session. The server echoes the
 * request's ids, and a first send from /new has neither, so the ack arrives id-less and this is
 * the only way to tell this tab's own ack from another tab's. One per tab, like terminalQuests.
 */
export class BlankRapidReplyTracker {
  private readonly pending = new Set<symbol>();

  /** Registers an in-flight request; returns its release, safe to call more than once. */
  begin(): () => void {
    const token = Symbol('blank-rapid-reply');
    this.pending.add(token);
    return () => {
      this.pending.delete(token);
    };
  }

  /** Claims one in-flight request for an arriving id-less ack; false when none is ours. */
  claim(): boolean {
    const token = this.pending.values().next().value;
    if (token === undefined) return false;
    this.pending.delete(token);
    return true;
  }
}

export const blankRapidReplies = new BlankRapidReplyTracker();

/**
 * Whether a rapid-reply ack belongs to the viewed session: the stream-frame rule when it carries a
 * session id, the held quest when it carries only a quest id, and an in-flight request of this
 * tab's own when it carries neither (see BlankRapidReplyTracker).
 */
export function shouldAcceptRapidReply(
  params: Parameters<typeof shouldAcceptStreamFrame>[0] & { claimBlank: () => boolean }
): boolean {
  const { claimBlank, ...frame } = params;
  if (frame.frameSessionId) return shouldAcceptStreamFrame(frame);
  if (frame.frameQuestId) return frame.current.quest?.id === frame.frameQuestId;
  return claimBlank();
}

/**
 * Whether switching the viewed session from `prevSessionId` to `nextSessionId` must drop the
 * held state. Kept only when it belongs to the new session, or while the tab's own send is
 * minting it (null/optimistic -> optimistic -> real).
 */
export function shouldResetOnSessionChange(
  prevSessionId: string | null,
  nextSessionId: string | null,
  current: Pick<IChatCompletion, 'quest'>
): boolean {
  if (isOptimisticId(nextSessionId)) return false;
  if (!nextSessionId) return true;
  const questSessionId = current.quest?.sessionId;
  if (questSessionId) return questSessionId !== nextSessionId;
  return !isCreatingSession(prevSessionId);
}

/** Whether the composer should show Stop for `sessionId`. */
export function isChatCompletionActiveFor(chatCompletion: IChatCompletion, sessionId: string | null): boolean {
  const active =
    !chatCompletion.completed && (!!chatCompletion.statusMessage || chatCompletion.quest?.status === 'running');
  if (!active) return false;
  const questSessionId = chatCompletion.quest?.sessionId;
  // No session on the quest yet: the tab's own send, still awaiting its first frame.
  if (!questSessionId) return true;
  return questSessionId === sessionId || isOptimisticId(sessionId);
}

const TERMINAL_QUEST_LIMIT = 100;

const toMs = (value: Date | string | undefined | null): number | null => {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? null : ms;
};

/**
 * Remembers quests already seen terminal so a retried or reordered 'running' frame that
 * lands after 'done'/'stopped' can't flip the composer back to Stop. updatedAt alone can't
 * order them: it rarely changes between chunks of one run.
 */
export class TerminalQuestTracker {
  private readonly terminal = new Map<string, number | null>();

  constructor(private readonly limit = TERMINAL_QUEST_LIMIT) {}

  markTerminal(questId: string, updatedAt?: Date | string | null): void {
    this.terminal.delete(questId);
    this.terminal.set(questId, toMs(updatedAt));
    if (this.terminal.size > this.limit) {
      const oldest = this.terminal.keys().next().value;
      if (oldest !== undefined) this.terminal.delete(oldest);
    }
  }

  /** Drops the mark, for a caller that deliberately re-runs an existing quest id. */
  forget(questId: string): void {
    this.terminal.delete(questId);
  }

  /**
   * True for a non-terminal frame of a quest already seen terminal. A strictly newer
   * updatedAt means the server restarted the quest, so it is let through (and unmarked).
   */
  isStaleFrame(questId: string, status: string | null | undefined, updatedAt?: Date | string | null): boolean {
    if (isTerminalQuestStatus(status) || !this.terminal.has(questId)) return false;
    const terminalAt = this.terminal.get(questId) ?? null;
    const incomingAt = toMs(updatedAt);
    if (terminalAt !== null && incomingAt !== null && incomingAt > terminalAt) {
      this.terminal.delete(questId);
      return false;
    }
    return true;
  }
}

// One per tab: the chat-completion subscription is mounted once (ChatCompletionProvider),
// and re-run callers (handleLLMCommand with an existing questId) must reach the same marks.
export const terminalQuests = new TerminalQuestTracker();

/**
 * Stop request failed. Revert to the pre-stop state while the quest may still be running;
 * mark it complete once the cache says it has ended. A frame that already moved the state
 * past "Cancelling..." wins.
 */
export function resolveStopFailure(
  current: IChatCompletion,
  beforeStop: IChatCompletion,
  cachedQuestStatus: string | null | undefined,
  cancellingStatusMessage: string
): IChatCompletion {
  if (current.statusMessage !== cancellingStatusMessage) return { ...current, stopped: false };
  if (isTerminalQuestStatus(cachedQuestStatus))
    return { ...current, completed: true, stopped: false, statusMessage: undefined };
  return {
    ...current,
    // Frames that landed meanwhile advanced the held quest; only a placeholder is reverted.
    quest: current.quest?.id ? current.quest : beforeStop.quest,
    stopped: false,
    statusMessage: beforeStop.statusMessage,
  };
}

/**
 * After the send request returns, pin the quest it created so the recovery poll has an id to
 * reconcile against if the websocket never delivers the stream. No-op once a frame has already
 * adopted a quest or the turn has ended.
 */
export function adoptSentQuest(
  current: IChatCompletion,
  quest: Pick<IChatHistoryItemDocument, 'id' | 'sessionId' | 'type' | 'status'>
): IChatCompletion {
  if (current.completed || current.quest?.id) return current;
  return {
    ...current,
    quest: { id: quest.id, sessionId: quest.sessionId, type: quest.type, status: quest.status ?? 'running' },
  };
}

type StoredTurn = Pick<IChatHistoryItem, 'sessionId' | 'type' | 'status' | 'promptMeta'> & {
  id?: string;
  updatedAt?: Date | string;
};

/**
 * A reload or a notebook switch drops the held state while the reply keeps running, and the next
 * frame can be minutes away. Holds the stored running turn so Stop shows and works at once. A turn
 * whose server died is released by the recovery poll in useStreamingMessageMerge.
 */
export function adoptRunningQuest(
  current: IChatCompletion,
  turn: StoredTurn | undefined,
  view: { sessionId: string; viewerId: string | null | undefined },
  tracker: TerminalQuestTracker = terminalQuests
): IChatCompletion {
  if (!current.completed || turn?.status !== 'running') return current;
  const { id, sessionId, type, status } = turn;
  if (!id || isOptimisticId(id) || sessionId !== view.sessionId) return current;
  // Already held: this tab has seen it end (a Stop) before the cache caught up.
  if (current.quest?.id === id) return current;
  const senderId = turn.promptMeta?.session?.userId;
  if (senderId && senderId !== view.viewerId) return current;
  if (tracker.isStaleFrame(id, status, turn.updatedAt)) return current;
  return { ...IDLE_CHAT_COMPLETION, completed: false, quest: { id, sessionId, type, status } };
}
