import type { ChatMessage, ChatToolCall, ChatUsage, ModelPhase } from '@shared/chat';
import { AUTO_COMPACT_PERCENT, autoCompactThreshold } from '@shared/contextLimit';
import { pendingCodePhrase, type PendingCode } from './codeStream';
import { activePhrase } from './toolRows';

export { contextTokens, inputSide, latestReply } from '@shared/contextLimit';

/**
 * What the status line under the transcript knows about the turn in flight.
 *
 * `tokens` is deliberately nullable and deliberately server-sourced. The completions endpoint
 * reports usage per request, so the count only becomes real when a round trip finishes; until
 * then the field is ABSENT rather than estimated. A client-side guess that reads as an
 * authoritative number is worse than a number that shows up a second late.
 */
export interface TurnProgress {
  /** Epoch ms the turn started, for the elapsed clock. Local, because only this client knows it. */
  startedAt: number;
  /** Sum of the server's counts for the round trips that have COMPLETED. Null until the first. */
  tokens: number | null;
  /** The same report the count came from, for the split and the cost. */
  usage?: ChatUsage | null;
  /**
   * The live tail of what the model is REASONING, when that is the last thing that arrived.
   *
   * Main emits a 'reasoning' event per chunk and the thread deliberately draws none of it, so a
   * model that thinks for five minutes before writing a word arrives as five minutes of nothing
   * - which is how a turn mid-thought and a turn whose stream died came to render identically,
   * both as "Responding...". Held here rather than on the message because it is not part of the
   * reply: it is evidence that the turn is alive, and the one thing in flight that the
   * transcript has no copy of.
   *
   * Bounded to REASONING_TAIL_CHARS and republished no more than once a second - see
   * EVENT_STAMP_RESOLUTION_MS. Cleared the moment text or a tool arrives.
   */
  reasoning?: string;
  /**
   * Epoch ms the last stream event arrived, which is the only thing separating a working turn
   * from a dead one. Elapsed-since-start cannot: a turn that stopped receiving anything twenty
   * minutes ago renders exactly like one streaming tokens right now.
   *
   * Stamped once per batched flush of live events and no finer - see EVENT_STAMP_RESOLUTION_MS.
   * Absent until the first event, which is what `startedAt` stands in for.
   */
  lastEventAt?: number;
  /** The reply being written, for the stats rail beside it; it is not always the last message. */
  messageId?: string;
  /** A resumed reply: what its message already stores is from the runs before this one. */
  continued?: boolean;
  /**
   * Epoch ms the first request went out, after the turn's setup; see withPhase. Null on a reply
   * this window opened mid-stream, whose first request it never saw.
   */
  requestAt?: number | null;
  /** Epoch ms the model's first output of any kind arrived, for the stats rail; see withPhase. */
  firstTokenAt?: number;
  /** Thinking time of the phases that have ended, in ms; see withPhase. */
  thinkingMs?: number;
  /** Epoch ms the phase in flight started thinking, while it still is. */
  thinkingSince?: number;
}

/**
 * How long a turn may go quiet before the line stops claiming it is working.
 *
 * Measured against this server rather than guessed: a thinking model sends NOTHING while it
 * thinks - the completions stream carries no frame for it - so the quiet before a Claude turn's
 * first token is normal and long. Two turns timed through the hosted backend went 12.5s and 42s
 * from the request to their first event, and a resumed turn on a large conversation was reported
 * at over a minute. A threshold under that would call every thinking turn stalled, which is how
 * a warning stops being read. The case this exists for sat at "Responding..." for 27 minutes.
 *
 * The waiting line says only that it is waiting, and how long: see activityDetail.
 */
export const STALL_AFTER_MS = 45_000;

/**
 * The finest `lastEventAt` is recorded to.
 *
 * A stamp per delta would hand back exactly what the renderer's frame batching buys - see the
 * live-event path in useChat. Nothing reads this at a finer grain than whole seconds against a
 * ten-second threshold, so a coarse stamp costs the display nothing and saves a state update on
 * every frame of a fast stream.
 */
export const EVENT_STAMP_RESOLUTION_MS = 1000;

/**
 * How much of the model's reasoning is kept for the disclosure.
 *
 * A tail, and bounded where it is accumulated rather than where it is shown: a long think runs
 * to tens of thousands of tokens and none of it is worth holding in state to print twelve lines.
 */
export const REASONING_TAIL_CHARS = 2000;

/**
 * New input, cache writes and output. Cache reads are left out: a long tool loop re-reads the
 * same context every round, which inflates the figure into the millions while costing a tenth
 * of fresh input. They stay in the tooltip split, and the cost figure already prices them.
 *
 * NOT the number to measure the context window with - see `inputSide`, which is the other half
 * of this distinction and includes exactly what this drops.
 */
export function totalTokens(usage: ChatUsage | undefined): number | null {
  if (!usage) return null;
  const total = (usage.inputTokens ?? 0) + (usage.cacheCreationInputTokens ?? 0) + (usage.outputTokens ?? 0);
  return total > 0 ? total : null;
}

/** "$3.20", or four places where two would round a real charge away to "$0.00". */
function formatUsd(usd: number): string {
  return `$${usd.toFixed(usd < 0.01 ? 4 : 2)}`;
}

/** Customer costs use the server's credits; developers can opt into its dollar figure. */
export function formatCost(usage: ChatUsage | null | undefined, showDollars = false): string | null {
  if (showDollars && usage?.usdCost !== undefined) return formatUsd(usage.usdCost);
  return formatCreditsSpent(usage);
}

/** Missing credit usage is unknown; a sub-credit charge must not look free. */
export function formatCreditsSpent(usage: ChatUsage | null | undefined): string | null {
  const credits = usage?.creditsUsed;
  if (credits === undefined) return null;
  // Spending under a credit is still spending, and rounding it to "0 credits" says it was free -
  // the same lie this file refuses to tell by rendering an absent figure as a zero.
  if (credits > 0 && Math.round(credits) === 0) return '<1 credit';
  return `${formatCredits(credits)} ${Math.round(credits) === 1 ? 'credit' : 'credits'}`;
}

/** Token details, with dollar costs only when the developer explicitly enables them. */
export function describeReplyCost(usage: ChatUsage | null | undefined, showDollars = false): string | null {
  const lines: string[] = [];
  const split = describeSplit(usage);
  if (split) lines.push(split);
  if (showDollars && usage?.usdCost !== undefined) lines.push(formatUsd(usage.usdCost));
  return lines.length === 0 ? null : lines.join('\n');
}

/** The four-way split, for a tooltip: "12k new input, 1.1M cached, 40k cache write, 3.2k output". */
export function describeSplit(usage: ChatUsage | null | undefined): string | null {
  if (!usage) return null;
  const parts: [number | undefined, string][] = [
    [usage.inputTokens, 'new input'],
    [usage.cacheReadInputTokens, 'cached'],
    [usage.cacheCreationInputTokens, 'cache write'],
    [usage.outputTokens, 'output'],
  ];
  const shown = parts.filter((part): part is [number, string] => part[0] !== undefined);
  return shown.length === 0 ? null : shown.map(([count, label]) => `${formatTokens(count)} ${label}`).join(', ');
}

/** "12s", "3m 7s", "1h 4m" - the same shape at every scale, so the line never changes width much. */
export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** Compact counts: "820", "1.1k", "12k", "1.2M". One decimal only where it still carries meaning. */
export function formatTokens(count: number): string {
  if (count < 1000) return String(count);
  // Rounded before the unit is picked, so 9999 reads "10k" and 999999 "1.0M".
  const tenths = Math.round(count / 100);
  if (tenths < 100) return `${(tenths / 10).toFixed(1)}k`;
  const thousands = Math.round(count / 1000);
  if (thousands < 1000) return `${thousands}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

/**
 * The third field: WHAT the turn is doing, and - where the transcript cannot show it - a way in.
 *
 * Read off the state the turn already publishes - tool statuses, the progress lines the slow
 * tools report - rather than asked for. Approval outranks everything, because a turn parked at
 * the gate is not working on anything at all.
 *
 * The line DISCLOSES ONLY WHAT THE TRANSCRIPT IS NOT ALREADY SHOWING, which is nearly nothing:
 * prose streams into the thread as it arrives, tool rows are drawn there with their own
 * disclosures, and an approval is a card the user is already looking at. Naming any of those a
 * second time under the line is the same words twice on one screen. The exceptions are the two
 * things the thread genuinely does not have: code being written, which presentReply HIDES, and
 * a stream that has gone quiet, which is an absence and so cannot be drawn anywhere.
 *
 * So most kinds carry a label and nothing else. `pending` is a handle on the live body rather
 * than a rendered string, because this is recomputed on every frame of a stream and the detail
 * is built only once somebody opens it. See activityDetail.
 */
export type TurnActivity =
  | { kind: 'approval'; label: string }
  | { kind: 'tool'; label: string }
  | { kind: 'tools'; label: string }
  | { kind: 'writing'; label: string }
  | { kind: 'code'; label: string; pending: PendingCode }
  | { kind: 'text'; label: string }
  | { kind: 'thinking'; label: string; reasoning?: string }
  | { kind: 'stalled'; label: string; silentMs: number };

export const COMPACTING_LABEL = 'Compacting conversation - context limit reached';

/** As much of a label as fits a line that must not wrap at any window width. */
const MAX_LABEL_CHARS = 90;

/** Whitespace flattened and the whole thing capped: a label is one line or it is not a label. */
function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= MAX_LABEL_CHARS ? flat : `${flat.slice(0, MAX_LABEL_CHARS - 3)}...`;
}

/**
 * What a running call is doing, in present tense. Never read from the call's input: the transcript row
 * already draws the command or path, and this line must not repeat what the thread shows. Falls
 * back from what the tool reports about its own progress (which a collapsed row does not draw)
 * to its bare phrase.
 */
function runningLabel(call: ChatToolCall): string {
  return oneLine(call.progress ?? '') || activePhrase(call.name);
}

/**
 * Whether prose for the ROUND IN FLIGHT is arriving.
 *
 * Not "has this reply said anything". A turn that spoke, ran tools and is now composing its
 * next step has said plenty and is saying nothing, and "Responding..." sitting over a finished
 * tool row is exactly the stale label this line exists to stop - it is also why "Thinking..."
 * was almost never seen, since the first sentence of a turn made the whole rest of it read as
 * responding.
 *
 * Text that arrives after a round's tool calls opens a NEW round (see appendText in
 * shared/liveReply), so a last round carrying calls is a round that has no prose yet. A message
 * stored before rounds were recorded has none to read, and falls back to its flattened content.
 */
export function writingProse(message: ChatMessage | undefined | null): boolean {
  if (!message) return false;
  const open = message.rounds?.[message.rounds.length - 1];
  if (!open) return message.content.length > 0;
  return open.toolCallIds.length === 0 && open.text.length > 0;
}

export function describeActivity(
  calls: readonly ChatToolCall[],
  hasText: boolean,
  pending: PendingCode | null = null,
  reasoning?: string,
  phase: ModelPhase | null = null
): TurnActivity {
  if (calls.some(call => call.status === 'awaiting-approval'))
    return { kind: 'approval', label: 'Waiting for your answer' };

  const running = calls.filter(call => call.status === 'running');
  if (running.length === 1) return { kind: 'tool', label: runningLabel(running[0]) };
  if (running.length > 1) return { kind: 'tools', label: `Running ${running.length} tools...` };
  // A call the model has opened but not finished, named as the tool it will be: writing the
  // call's arguments (a whole file, a long command) is what takes the time, not running it.
  if (phase?.kind === 'writing-tool') return { kind: 'writing', label: activePhrase(phase.name) };
  if (pending) return { kind: 'code', label: pendingCodePhrase(pending), pending };

  // Reasoning outranks both words below it, and only those two. A model that wrote a sentence
  // and then thought for four minutes is NOT still responding - nothing has been added to the
  // reply in all that time - and reporting it as such is the five-to-ten-minute "Responding..."
  // that this line was built to end.
  if (reasoning) return { kind: 'thinking', label: 'Thinking...', reasoning };
  // A thinking block whose text the provider omits sends markers and nothing else, so only the
  // phase knows the model went back to thinking after the prose already in this round.
  if (phase?.kind === 'thinking') return { kind: 'thinking', label: 'Thinking...' };

  // "Responding..." says little, and that is correct here: the words it would otherwise repeat
  // are being drawn in the thread a few lines above as they arrive.
  return hasText ? { kind: 'text', label: 'Responding...' } : { kind: 'thinking', label: 'Thinking...' };
}

/**
 * The same activity, or a stalled one wrapping it when nothing has arrived for a while.
 *
 * Applied where `now` already ticks rather than inside describeActivity, which is computed from
 * the thread and knows nothing about the clock. See TurnStatus.
 *
 * A running tool, a call still being written and a waiting approval are never called stalled:
 * the silence is theirs - a call's arguments reach nobody until it is complete, a
 * command can take minutes without printing a line, and an approval is waiting on the user by
 * definition - and "Waiting for the model" would name the wrong thing entirely.
 */
export function withStall(activity: TurnActivity, turn: TurnProgress, now: number): TurnActivity {
  if (
    activity.kind === 'approval' ||
    activity.kind === 'tool' ||
    activity.kind === 'tools' ||
    activity.kind === 'writing'
  )
    return activity;

  const silentMs = now - (turn.lastEventAt ?? turn.startedAt);
  if (silentMs < STALL_AFTER_MS) return activity;
  return { kind: 'stalled', label: `Waiting for the model... ${formatElapsed(silentMs)}`, silentMs };
}

/** What the line discloses, built only for an OPEN disclosure. */
export interface ActivityDetail {
  /** A block of text, already bounded to a tail this view can hold. */
  body?: string;
}

/**
 * Whether the label has anything behind it, cheaply enough to ask on every frame.
 *
 * False for everything the thread already draws, which is what keeps the line from being a
 * second copy of the reply. Deliberately not "is the detail non-empty", which would mean
 * building the detail to find out - the one thing a collapsed line must never do.
 */
export function hasActivityDetail(activity: TurnActivity): boolean {
  if (activity.kind === 'code') return activity.pending.body.trim().length > 0;
  if (activity.kind === 'thinking') return (activity.reasoning ?? '').trim().length > 0;
  return false;
}

const DETAIL_CHARS = 1200;
const DETAIL_LINES = 12;

/** The end of a stream, which is where the news is. Bounded twice: characters, then lines. */
function tailBlock(text: string): string {
  const tail = text.length > DETAIL_CHARS ? text.slice(text.length - DETAIL_CHARS) : text;
  const lines = tail.split('\n');
  return (lines.length > DETAIL_LINES ? lines.slice(lines.length - DETAIL_LINES) : lines).join('\n').trim();
}

/**
 * The live detail behind the label - the only expensive thing in this file.
 *
 * Called ONLY from an expanded disclosure, once per render of it, and bounded to a capped tail of
 * the hidden stream. Nothing here grows with the length of a turn, and nothing here repeats
 * something the thread is already drawing.
 *
 * A waiting turn has nothing behind it and opens nothing. There is a live stream to show or
 * there is not; an explanation of why a stream is empty is a thing the user should not have to
 * read, let alone click for.
 */
export function activityDetail(activity: TurnActivity): ActivityDetail | null {
  if (activity.kind === 'code') return { body: tailBlock(activity.pending.body) };
  if (activity.kind === 'thinking') return activity.reasoning ? { body: tailBlock(activity.reasoning) } : null;
  return null;
}

/**
 * The status line's clock: the turn's own time, with every wait on the user left out.
 *
 * A card waits for a click with no deadline (see ApprovalGate), so a clock that kept running
 * through it would count the user's thinking as the agent's work and read as a countdown.
 * Held in the renderer, not main: it is a display of this window's turn, and a window that
 * opens onto a turn already waiting starts its hold from then.
 */
export interface TurnClock {
  startedAt: number;
  /** Waits on the user that have ended, in ms. */
  pausedMs: number;
  /** Epoch ms the wait in progress began, or null while the turn is not waiting. */
  pausedSince: number | null;
}

export function startClock(startedAt: number): TurnClock {
  return { startedAt, pausedMs: 0, pausedSince: null };
}

/** The clock held or released to match whether the turn waits on the user; the same object when unchanged. */
export function holdClock(clock: TurnClock, waiting: boolean, now: number): TurnClock {
  if (waiting === (clock.pausedSince !== null)) return clock;
  if (waiting) return { ...clock, pausedSince: now };
  return { ...clock, pausedMs: clock.pausedMs + Math.max(0, now - (clock.pausedSince ?? now)), pausedSince: null };
}

export function clockElapsedMs(clock: TurnClock, now: number): number {
  return Math.max(0, (clock.pausedSince ?? now) - clock.startedAt - clock.pausedMs);
}

/**
 * The whole line, dot-separated, as one string - which is also how a test can read it. A null
 * `elapsedMs` leaves the clock out: a turn waiting on the user shows no time at all.
 */
export function statusFields(
  turn: TurnProgress,
  elapsedMs: number | null,
  activity: string,
  showDollars = false,
  rate: string | null = null
): string[] {
  const cost = formatCost(turn.usage, showDollars);
  return [
    ...(elapsedMs === null ? [] : [formatElapsed(elapsedMs)]),
    ...(turn.tokens === null ? [] : [`${formatTokens(turn.tokens)} tokens`]),
    ...(cost ? [cost] : []),
    ...(rate ? [rate] : []),
    activity,
  ];
}

/**
 * How full the conversation's context is, and what the account has left to spend.
 *
 * Every field is nullable and every null means NOT KNOWN rather than zero: a fresh conversation
 * has measured no request, a backend may state no window, and `/api/v1/me` can be unreachable.
 * A stand-in zero in any of them reads as a fact the server never stated.
 */
export interface ComposerUsage {
  contextSnapshot?: import('@shared/contextBreakdown').ContextSnapshot | null;
  contextTokens: number | null;
  contextLimit: number | null;
  modelWindow?: number | null;
  /** The account's personal credit balance. Null when it could not be read. */
  credits: number | null;
  /** Backend-stated grant for one monthly plan cycle. Null when no finite allowance was stated. */
  monthlyAllowance?: number | null;
  /** Why the balance is null, for the tooltip. Never set alongside a real balance. */
  creditsError?: string;
  /** What the last completed turn cost, for the tooltip's split. Deliberately a SEPARATE figure. */
  lastTurn?: ChatUsage | null;
}

/** Percentage of a model window, retained for context accounting outside the footer indicator. */
export function contextPercent(tokens: number | null, window: number | null): number | null {
  if (tokens === null || window === null || window <= 0) return null;
  return Math.round((tokens / window) * 100);
}

export function creditAllowancePercent(balance: number | null, allowance: number | null): number | null {
  if (balance === null || allowance === null || allowance <= 0) return null;
  return (balance / allowance) * 100;
}

export function allowanceColor(percent: number | null): 'neutral' | 'primary' | 'warning' | 'danger' {
  if (percent === null) return 'neutral';
  if (percent <= 10) return 'danger';
  if (percent <= 25) return 'warning';
  return 'primary';
}

export function allowanceArc(percent: number): number {
  if (percent <= 0) return 0;
  return Math.min(100, Math.max(4, percent));
}

export function occupancyColor(percent: number | null): 'neutral' | 'primary' | 'warning' | 'danger' {
  if (percent === null) return 'neutral';
  if (percent >= AUTO_COMPACT_PERCENT) return 'danger';
  if (percent >= 75) return 'warning';
  return 'primary';
}

export function occupancyArc(percent: number): number {
  return Math.min(100, Math.max(4, percent));
}

export function formatOccupancy(percent: number, tokens: number): string {
  if (percent === 0 && tokens > 0) return '<1%';
  return `${percent}%`;
}

export function describeCompaction(limit: number, modelWindow: number | null): string {
  const at = `Compacts automatically at ${formatTokens(autoCompactThreshold(limit))}`;
  return modelWindow !== null && modelWindow > limit
    ? `${at} - the model's own window is ${formatTokens(modelWindow)}`
    : at;
}

function formatAllowancePercent(percent: number, balance: number): string {
  if (percent < 1 && balance > 0) return '<1%';
  return `${Math.round(percent)}%`;
}

export function usageLabel(usage: ComposerUsage): string | null {
  const percent = creditAllowancePercent(usage.credits, usage.monthlyAllowance ?? null);
  if (percent !== null)
    return `Credits ${formatAllowancePercent(percent, usage.credits ?? 0)} of monthly plan allowance`;
  if (usage.credits !== null) return 'Credits personal balance; no monthly plan allowance';
  return usage.creditsError ? `Credits unavailable - ${usage.creditsError}` : 'Credits loading';
}

/** "31,667" - the balance as the server stated it, grouped so a five-figure number stays readable. */
export function formatCredits(balance: number): string {
  return Math.round(balance).toLocaleString('en-US');
}

export function describeUsage(usage: ComposerUsage, showDollars = false): string | null {
  const lines: string[] = [];
  const percent = creditAllowancePercent(usage.credits, usage.monthlyAllowance ?? null);
  if (usage.credits === null) lines.push(`Credits - ${usage.creditsError ?? 'loading'}`);
  else if (percent === null)
    lines.push(`Credits ${formatCredits(usage.credits)} personal balance - no monthly plan allowance`);
  else {
    const allowance = usage.monthlyAllowance ?? 0;
    lines.push(
      `Credits ${formatCredits(usage.credits)} personal balance / ${formatCredits(allowance)} monthly plan allowance (${formatAllowancePercent(percent, usage.credits)})`
    );
  }

  const split = describeSplit(usage.lastTurn);
  if (split) {
    const cost = formatCost(usage.lastTurn, showDollars);
    lines.push(`Last turn ${split}${cost ? ` - ${cost}` : ''}`);
  }

  return lines.join('\n');
}
