import { DEFAULT_NOTIFY_SCOPE, type NotifyScope } from './attention';
import { deriveTaskAgentState } from './agentState';
import type { ChatMessage, ChatSessionStatus, ChatSessionStatusEvent, ChatSessionSummary, ChatToolCall } from './chat';
import type { LocalLoopDetail, LocalLoopSummary } from './localLoops';
import { descendantsOf } from './spawnTree';
import { personasUnder } from './stagePersonas';
import { describeToolInput } from './toolDetail';
import { noticePhrase } from './toolPhrases';

/*
 * The needs-you rules, shared by the renderer (which announces while a window is open) and main
 * (which announces when none is; see main/attention/needsYouMonitor.ts). Both must say the same thing.
 */

/**
 * The status a session shows. Main sends a finished reply nobody has opened as 'needs-action' with
 * `unreadReply` (main/chat/SessionActivity.ts eventFor), so the Agents board and the dock badge can list
 * it; but the user has nothing to act on, so every state label reads it as 'done'. Must stay the one rule
 * for the renderer's status map (applyStatusEvents) and the menu bar's (WatchService).
 */
export function shownStatus(event: Pick<ChatSessionStatusEvent, 'status' | 'unreadReply'>): ChatSessionStatus {
  return event.unreadReply ? 'done' : event.status;
}

/** Tool calls parked at the approval gate; shared with the peek drawer, which answers them. */
export function pendingCallsIn(messages: readonly ChatMessage[]): ChatToolCall[] {
  return messages.flatMap(message =>
    (message.toolCalls ?? []).filter(call => call.status === 'awaiting-approval' && call.approvalId)
  );
}

/** Sessions that are in needs-action now and were not before: one notice each per entry. */
export function enteredNeedsYou(
  previous: ReadonlyMap<string, ChatSessionStatus>,
  next: ReadonlyMap<string, ChatSessionStatus>
): string[] {
  return [...next]
    .filter(([id, status]) => status === 'needs-action' && previous.get(id) !== 'needs-action')
    .map(([id]) => id);
}

/**
 * Sessions whose needs-you entries alert: a parent with agents, and every agent its stage shows.
 * With the `all` scope every other session alerts too; with `agents` (the default) plain sessions
 * stay quiet. Archived sessions and anything under an archived one never alert, by the same rule
 * the roster hides them with.
 */
export function alertableSessions(
  sessions: readonly ChatSessionSummary[],
  scope: NotifyScope = DEFAULT_NOTIFY_SCOPE
): ReadonlySet<string> {
  const alertable = new Set(agentTreeSessions(sessions));
  if (scope === 'all') {
    const byId = new Map(sessions.map(session => [session.id, session]));
    for (const session of sessions) if (!underArchived(byId, session.id)) alertable.add(session.id);
  }
  return alertable;
}

/** Sessions in an orchestration: a parent with agents, and every agent its stage shows. */
function agentTreeSessions(sessions: readonly ChatSessionSummary[]): ReadonlySet<string> {
  const archived = new Set(sessions.filter(session => session.archived).map(session => session.id));
  const roots = new Set(sessions.filter(session => session.origin).map(session => rootSessionOf(sessions, session.id)));
  const inTree = new Set<string>();
  for (const root of roots) {
    if (archived.has(root)) continue;
    const agents = descendantsOf(sessions, root).map(({ session }) => session.id);
    if (agents.length === 0) continue;
    inTree.add(root);
    for (const id of agents) inTree.add(id);
  }
  return inTree;
}

/** `sessionId` or any session above it in its spawn chain is archived. */
function underArchived(byId: ReadonlyMap<string, ChatSessionSummary>, sessionId: string): boolean {
  const visited = new Set<string>();
  let current = byId.get(sessionId);
  while (current && !visited.has(current.id)) {
    if (current.archived) return true;
    visited.add(current.id);
    const parentId = current.origin?.parentSessionId;
    current = parentId ? byId.get(parentId) : undefined;
  }
  return false;
}

/**
 * Alertable sessions waiting on the user, by deriveTaskAgentState's rule: a live approval or question,
 * or a worker task waiting on a decision. Deleted sessions are not listed, so they never count.
 */
export function needsYouCount(
  statuses: ReadonlyMap<string, ChatSessionStatus>,
  sessions: readonly ChatSessionSummary[],
  scope: NotifyScope = DEFAULT_NOTIFY_SCOPE
): number {
  return countWaiting(statuses, sessions, scope);
}

function countWaiting(
  statuses: ReadonlyMap<string, ChatSessionStatus>,
  sessions: readonly ChatSessionSummary[],
  scope: NotifyScope,
  unreadReplies?: ReadonlySet<string>
): number {
  const alertable = alertableSessions(sessions, scope);
  return sessions.filter(
    session =>
      alertable.has(session.id) &&
      (unreadReplies?.has(session.id) || deriveTaskAgentState(session, statuses.get(session.id)) === 'needs-you')
  ).length;
}

/**
 * The dock badge: every session waiting on the user, whatever the notify scope. The scope decides
 * who may interrupt (notices, the chime); the badge answers whether anything is waiting at all, so a
 * plain session parked on an approval must show on it too. Archived and deleted sessions still never count.
 * `unreadReplies` are finished replies a shownStatus map reads as 'done': they still badge (they are the
 * Agents board's Finished and Failed rows). Main's own map keeps them 'needs-action' and passes none.
 */
export function needsYouBadgeCount(
  statuses: ReadonlyMap<string, ChatSessionStatus>,
  sessions: readonly ChatSessionSummary[],
  unreadReplies: ReadonlySet<string> = new Set()
): number {
  return countWaiting(statuses, sessions, 'all', unreadReplies);
}

/** The top of `sessionId`'s spawn chain among the listed sessions; itself when it was not spawned. */
export function rootSessionOf(sessions: readonly ChatSessionSummary[], sessionId: string): string {
  const byId = new Map(sessions.map(session => [session.id, session]));
  const visited = new Set<string>();
  let current = sessionId;
  while (!visited.has(current)) {
    visited.add(current);
    const parentId = byId.get(current)?.origin?.parentSessionId;
    if (!parentId || !byId.has(parentId)) return current;
    current = parentId;
  }
  return current;
}

/** "<name> needs you", naming an agent by the persona the Tavern gives it under `rootId`. */
export function needsYouTitle(sessions: readonly ChatSessionSummary[], sessionId: string, rootId: string): string {
  const session = sessions.find(candidate => candidate.id === sessionId);
  if (!session) return 'A session needs you';
  if (sessionId !== rootId) {
    const persona = personasUnder(sessions, rootId).get(sessionId);
    if (persona) return `${persona.label} needs you`;
  }
  return `${session.title.trim() || 'Untitled session'} needs you`;
}

/** What the session is waiting on: its request parked at the approval gate, in short. */
export function needsYouBody(messages: readonly ChatMessage[]): string {
  const call = pendingCallsIn(messages).at(-1);
  if (!call) return 'Waiting for your answer';
  return noticePhrase(call.name, call.input, describeToolInput(call));
}

/**
 * A Desktop loop ticket parked on the owner (a question it asked, or a block no other ticket will clear), or, with
 * no `ticketId`, the loop itself: capped, in error, or stalled per the watchdog.
 */
export interface LoopNeedsYouItem {
  loopId: string;
  loopName: string;
  ticketId?: string;
  title: string;
  reason: string;
  /** The ticket's latest unanswered question, when it asked one: answer it with localLoops.answerEvent. */
  eventId?: string;
}

/** Why the loop itself needs the owner, if it does: an error, a cap, or a watchdog alarm no run has followed. */
function loopLevelReason(detail: LocalLoopDetail): string | undefined {
  const { loop } = detail;
  if (loop.status === 'error') return `Error: ${loop.error ?? 'unknown'}`;
  if (loop.cappedUntil) return detail.idleReason ?? 'Capped';
  const latest = detail.events[0];
  const lastRun = detail.runs[0]?.startedAt ?? '';
  if (latest && (latest.kind === 'alarm' || latest.kind === 'watchdog') && latest.createdAt > lastRun)
    return `Stalled: ${latest.reason}`;
  return undefined;
}

/**
 * The loop's items waiting on the owner: the loop-level one first, then its tickets newest first. The tickets are
 * the ones the scheduler's summary counts as `needsYou` (main/loops/local/LocalLoopScheduler.ts summary): blocked,
 * and not on another ticket.
 */
export function loopNeedsYouItems(detail: LocalLoopDetail): LoopNeedsYouItem[] {
  const loopReason = loopLevelReason(detail);
  const loopItem: LoopNeedsYouItem[] = loopReason
    ? [{ loopId: detail.loop.id, loopName: detail.loop.name, title: detail.loop.name, reason: loopReason }]
    : [];
  const asked = new Map<string, string>();
  // events are newest first, so the first unanswered one per ticket is its latest question.
  for (const event of detail.events)
    if (event.kind === 'asked' && !event.resolution && event.ticketId && !asked.has(event.ticketId))
      asked.set(event.ticketId, event.id);
  const tickets = detail.tickets
    .filter(ticket => ticket.status === 'blocked' && !ticket.blockedOn)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map(ticket => {
      const eventId = asked.get(ticket.id);
      return {
        loopId: detail.loop.id,
        loopName: detail.loop.name,
        ticketId: ticket.id,
        title: ticket.title,
        reason: ticket.statusReason ?? 'Blocked',
        ...(eventId ? { eventId } : {}),
      };
    });
  return [...loopItem, ...tickets];
}

/** Desktop loop tickets waiting on the owner, plus each capped or errored loop, across loops: added to the dock badge. */
export function loopNeedsYouCount(summaries: readonly LocalLoopSummary[]): number {
  return summaries.reduce(
    (sum, { needsYou, loop }) => sum + needsYou + (loop.status === 'error' || loop.cappedUntil ? 1 : 0),
    0
  );
}
