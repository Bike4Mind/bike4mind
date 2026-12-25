import { deriveTaskAgentState, type AgentState } from '@shared/agentState';
import type { DesktopUser } from '@shared/auth';
import type { ChatSessionStatus, ChatSessionSummary, SessionBackgroundJobs } from '@shared/chat';
import { TOWN_MAX_SESSIONS, type TownSession, type TownUser } from '@shared/town';

const LIVE_STATES: ReadonlySet<AgentState> = new Set(['needs-you', 'working', 'waiting']);

/** An absolute path of two or more parts, after a space or an opening mark so URLs are left alone. */
const ABSOLUTE_PATH = /(^|[\s"'`(])(?:~|[A-Za-z]:)?(?:[\\/][^\\/\s"'`)]+)*[\\/]([^\\/\s"'`)]+)[\\/]?/g;
const EMAIL = /[^\s@<>()]+@[^\s@<>()]+\.[^\s@<>()]+/g;

/** A title often opens with the prompt, which can name a file or a person; the page gets neither in full. */
function pageTitle(title: string): string {
  const plain = title.replace(ABSOLUTE_PATH, '$1$2').replace(EMAIL, '[email]').trim();
  return plain.slice(0, 200) || 'Untitled session';
}

/**
 * This app's coding sessions as the page draws them, from the same list, status feed and state
 * rules as the Orchestrate stage (orchestrator/roster.ts). Live ones first, then the newest.
 * `presenting` hides titles and projects, as Mission Control does (missionControl/missionControlModel.ts).
 */
export function townSessions(
  sessions: readonly ChatSessionSummary[],
  statuses: ReadonlyMap<string, ChatSessionStatus>,
  background?: ReadonlyMap<string, SessionBackgroundJobs>,
  presenting = false
): TownSession[] {
  return sessions
    .filter(session => session.mode === 'code' && !session.archived)
    .map(session => ({
      session,
      state: deriveTaskAgentState(session, statuses.get(session.id), background?.get(session.id)),
    }))
    .sort(
      (a, b) =>
        Number(LIVE_STATES.has(b.state)) - Number(LIVE_STATES.has(a.state)) ||
        b.session.updatedAt.localeCompare(a.session.updatedAt)
    )
    .slice(0, TOWN_MAX_SESSIONS)
    .map(({ session, state }, index) => ({
      id: session.id,
      title: presenting ? `Session ${index + 1}` : pageTitle(session.title),
      project: presenting ? '' : (session.project?.name.split(/[\\/]/).filter(Boolean).pop() ?? ''),
      state,
    }));
}

/** The account as the page may know it. A username can be an email, so one that looks like it is not used. */
export function townUser(user: DesktopUser | undefined): TownUser {
  const name = [user?.nickname, user?.username].find(candidate => candidate?.trim() && !candidate.includes('@'));
  return { id: user?.id ?? '', name: name?.trim() ?? 'You', isAdmin: user?.isAdmin === true };
}
