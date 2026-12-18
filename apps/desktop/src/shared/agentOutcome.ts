import {
  HOST_STOPPED_STOP,
  isTurnBudgetStop,
  type ChatMessage,
  type ChatSession,
  type ChatSessionSummary,
} from './chat';
import { mentionedRefs } from './githubRefs';
import { latestTodos, todoProgress } from './todos';

/**
 * How a spawned session ended, classified once for the two audiences that read it.
 *
 * The parent model and the user are told different things about the same event - see
 * ChatService.describeChildOutcome for the model's half and `childOutcomeDisplay` for the
 * user's - and the two must never disagree about WHICH of these happened. So the branching
 * lives here and the wording lives in the callers.
 */
export type ChildOutcome =
  /** It answered and stopped on its own. */
  | 'finished'
  /** The run ended with no assistant turn in it at all. */
  | 'no-reply'
  /** Its last turn failed. */
  | 'failed'
  /** The agent loop's own budget ran out mid-task. See isTurnBudgetStop. */
  | 'turn-budget'
  /** It filled the model context. */
  | 'context-limit'
  /** The reply hit the length limit. */
  | 'max-tokens'
  /** Someone pressed stop. */
  | 'aborted';

/**
 * Outcomes where the child did not get its work done, which the UI marks red. 'max-tokens' and
 * 'no-reply' are not here: the run ended on its own, and the UI only notes a cut-short reply.
 */
const UNFINISHED_OUTCOMES: ReadonlySet<ChildOutcome> = new Set(['failed', 'aborted', 'turn-budget', 'context-limit']);

export function isUnfinishedOutcome(outcome: ChildOutcome | undefined): boolean {
  return outcome !== undefined && UNFINISHED_OUTCOMES.has(outcome);
}

/** Only the last assistant turn decides: an earlier failure that a later turn recovered from does not count. */
export function classifyMessagesOutcome(messages: readonly ChatMessage[]): ChildOutcome {
  const last = [...messages].reverse().find(message => message.role === 'assistant');
  if (!last) return 'no-reply';
  if (last.error) return 'failed';
  if (isTurnBudgetStop(last.stopReason)) return 'turn-budget';
  if (last.stopReason === 'context_limit') return 'context-limit';
  if (last.stopReason === 'max_tokens') return 'max-tokens';
  // A turn the host stopped under is reported as stopped, never as finished: it did not get to answer.
  if (last.stopReason === 'aborted' || last.stopReason === HOST_STOPPED_STOP) return 'aborted';
  return 'finished';
}

export const SNIPPET_MAX = 160;

/** One line of `text` for a roster row: whitespace collapsed, cut to `max` characters with a trailing '...'. */
export function snippetOf(text: string, max: number = SNIPPET_MAX): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= max) return collapsed;
  return `${collapsed.slice(0, Math.max(0, max - 3))}...`;
}

/**
 * The model the last assistant reply ran on, which can differ from the session's selected model.
 * A continued reply keeps its start model in `model`, so its last round's model wins.
 */
export function lastRanModelOf(messages: readonly ChatMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'assistant') return message.rounds?.at(-1)?.model || message.model || undefined;
  }
  return undefined;
}

/**
 * A session's sidebar and roster summary. The one place it is built, shared by main's SessionStore
 * and the renderer's own push after a send, so neither drops the derived fields.
 */
export function summarizeSession(session: ChatSession): ChatSessionSummary {
  const { messages, spawnSuggestions: _suggestions, loopRunApprovalMode: _loopMode, ...summary } = session;
  const lastAssistant = [...messages].reverse().find(message => message.role === 'assistant');
  const lastSnippet = lastAssistant ? snippetOf(plainText(closingText(lastAssistant))) : '';
  const lastModel = lastRanModelOf(messages);
  const totalUsdCost = sumUsage(messages, 'usdCost');
  const totalCredits = sumUsage(messages, 'creditsUsed');
  const githubRefs = mentionedRefs(messages);
  const items = latestTodos(messages);
  const plan = items && todoProgress(items);
  return {
    ...summary,
    messageCount: messages.length,
    ...(lastModel ? { lastModel } : {}),
    ...(lastAssistant ? { lastOutcome: classifyMessagesOutcome(messages) } : {}),
    ...(lastSnippet ? { lastSnippet } : {}),
    ...(totalUsdCost !== undefined ? { totalUsdCost } : {}),
    ...(totalCredits !== undefined ? { totalCredits } : {}),
    ...(githubRefs.length > 0 ? { githubRefs } : {}),
    ...(plan?.total ? { plan } : {}),
  };
}

/**
 * The prose a reply ended on. A tool-using reply's `content` opens with its first round's narration
 * ("Let me look at..."), so the last round that said anything is where its result is.
 */
export function closingText(message: ChatMessage): string {
  const spoken = message.rounds?.filter(round => round.text.trim() !== '');
  return spoken?.length ? spoken[spoken.length - 1].text : message.content;
}

/** Markdown syntax that reads as noise in a one-line excerpt: headings, emphasis, code ticks, links, list and quote markers. */
export function plainText(markdown: string): string {
  return markdown
    .replace(/```[^\n]*\n?/g, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+\.\s+)/gm, '')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[^\w*])\*(?!\s)([^*\n]+?)\*(?!\w)/g, '$1$2')
    .replace(/`([^`\n]*)`/g, '$1');
}

/** Sum of one usage field over every message, or undefined when no message reported it. */
function sumUsage(messages: readonly ChatMessage[], field: 'usdCost' | 'creditsUsed'): number | undefined {
  let total: number | undefined;
  for (const message of messages) {
    const value = message.usage?.[field];
    if (typeof value === 'number') total = (total ?? 0) + value;
  }
  return total;
}
