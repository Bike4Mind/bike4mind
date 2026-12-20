/*
 * What a running agent is doing, folded from its stream. Shared so main (the menu-bar summary and
 * the mini Tavern; see main/watch) and the renderer's roster describe an agent the same way.
 */
import type { ChatStreamEvent } from './chat';
import { describeToolInput } from './toolDetail';
import { activityPhrase, CHECKING_BACKGROUND_OUTPUT, preparingPhrase } from './toolPhrases';

export { CHECKING_BACKGROUND_OUTPUT };

/** What a running agent is doing right now, as far as its stream shows. Status only, never stored. */
export type AgentActivity =
  /** `target` is the session a session tool (session_read, session_send) is pointed at. */
  | { kind: 'tool'; tool: string; detail: string; target?: string }
  | { kind: 'phase'; phase: 'waiting' | 'thinking' | 'responding' | 'writing-tool'; tool?: string };

const SESSION_TOOL = /^session_/;

function sameActivity(a: AgentActivity, b: AgentActivity): boolean {
  if (a.kind === 'tool' && b.kind === 'tool')
    return a.tool === b.tool && a.detail === b.detail && a.target === b.target;
  if (a.kind === 'phase' && b.kind === 'phase') return a.phase === b.phase && a.tool === b.tool;
  return false;
}

function activityFor(event: ChatStreamEvent): AgentActivity | null | undefined {
  switch (event.type) {
    case 'tool-start': {
      const target = event.call.input.session_id;
      const activity: AgentActivity = { kind: 'tool', tool: event.call.name, detail: describeToolInput(event.call) };
      return SESSION_TOOL.test(event.call.name) && typeof target === 'string' ? { ...activity, target } : activity;
    }
    case 'tool-end':
      return { kind: 'phase', phase: 'waiting' };
    case 'phase':
      return event.phase.kind === 'writing-tool'
        ? { kind: 'phase', phase: 'writing-tool', tool: event.phase.name }
        : { kind: 'phase', phase: event.phase.kind };
    case 'done':
    case 'error':
      return null;
    default:
      return undefined;
  }
}

/**
 * Folds one stream event into the per-session activity map. Returns `current` itself whenever
 * nothing changes, so a React state setter fed this does not re-render on every delta.
 */
export function foldActivity(
  current: ReadonlyMap<string, AgentActivity>,
  event: ChatStreamEvent
): ReadonlyMap<string, AgentActivity> {
  const next = activityFor(event);
  if (next === undefined) return current;

  const existing = current.get(event.sessionId);
  if (next === null) {
    if (!existing) return current;
    const without = new Map(current);
    without.delete(event.sessionId);
    return without;
  }
  if (existing && sameActivity(existing, next)) return current;
  return new Map(current).set(event.sessionId, next);
}

export type ToolKind = 'edit' | 'read' | 'shell' | 'web' | 'agent' | 'other';

// Order matters: 'bash_list' is a shell tool, not a read, and 'session_read' is an agent tool.
const KIND_RULES: ReadonlyArray<readonly [ToolKind, RegExp]> = [
  ['agent', /session_/],
  ['edit', /write|edit|patch/],
  ['shell', /bash|shell|exec|command|process|terminal/],
  ['web', /web|browser|fetch|http/],
  ['read', /read|grep|glob|search|list|find/],
];

export function toolKind(name: string): ToolKind {
  const lowered = name.toLowerCase();
  return KIND_RULES.find(([, pattern]) => pattern.test(lowered))?.[0] ?? 'other';
}

// Matched only against a shell command, never a file path: editing check.ts is editing, not verifying.
const VERIFY_COMMAND = /\b(test|tests|vitest|jest|lint|typecheck|tsc|check|verify)\b/i;

/**
 * A shell call that checks work (tests, lint, typecheck). Read from the raw command, never from
 * activityLabel, which shortens `pnpm --filter api test` to `pnpm`.
 */
export function isVerifying(activity: AgentActivity | undefined): boolean {
  return activity?.kind === 'tool' && toolKind(activity.tool) === 'shell' && VERIFY_COMMAND.test(activity.detail);
}

const PHASE_LABEL = {
  waiting: 'Waiting on the model',
  thinking: 'Thinking',
  responding: 'Writing a reply',
} as const;

export function activityLabel(activity: AgentActivity): string {
  if (activity.tool === 'bash_output') return CHECKING_BACKGROUND_OUTPUT;
  if (activity.kind === 'tool') return activityPhrase(activity.tool, activity.detail);
  if (activity.phase === 'writing-tool') return preparingPhrase(activity.tool);
  return PHASE_LABEL[activity.phase];
}
