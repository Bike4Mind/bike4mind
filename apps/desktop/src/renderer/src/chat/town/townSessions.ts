import { deriveTaskAgentState, type AgentState } from '@shared/agentState';
import type { DesktopUser } from '@shared/auth';
import type { ChatArtifactSummary, ChatSessionStatus, ChatSessionSummary, SessionBackgroundJobs } from '@shared/chat';
import {
  TOWN_MAX_ARTIFACTS,
  TOWN_MAX_CHATS,
  TOWN_MAX_SESSIONS,
  withoutEmails,
  type TownArtifact,
  type TownChat,
  type TownSession,
  type TownTarget,
  type TownUser,
} from '@shared/town';
import { isUntouchedImport } from '../grouping';

const LIVE_STATES: ReadonlySet<AgentState> = new Set(['needs-you', 'working', 'waiting']);

/** An absolute path of two or more parts, or a file link, after a space or an opening mark so URLs are left alone. */
const ABSOLUTE_PATH =
  /(^|[\s"'`(=])(?:file:\/{2,3})?(?:~|[A-Za-z]:)?(?:[\\/][^\\/\s"'`)]+)*[\\/]([^\\/\s"'`)]+)[\\/]?/g;

/** A title often opens with the prompt, which can name a file or a person; the page gets neither in full. */
function pageTitle(title: string, untitled: string): string {
  const plain = withoutEmails(title.replace(ABSOLUTE_PATH, '$1$2')).trim();
  return plain.slice(0, 200) || untitled;
}

/**
 * What the page is sent: nothing archived, and no import before the user continues it here (see
 * ClaudeImportSettings). A Bike4Mind web chat came from the server, so it is listed like any other.
 */
const isListed = (session: Pick<ChatSessionSummary, 'archived' | 'importOrigin'>) =>
  !session.archived && (session.importOrigin?.kind === 'b4m-web' || !isUntouchedImport(session));

/**
 * This app's coding sessions as the page draws them, from the same list, status feed and state
 * rules as the Orchestrate stage (orchestrator/roster.ts). Live ones first, then the newest.
 * `presenting` hides titles and projects, as Mission Control does (missionControl/missionControlModel.ts).
 */
export function townSessions(
  sessions: readonly ChatSessionSummary[],
  statuses: ReadonlyMap<string, ChatSessionStatus>,
  background?: ReadonlyMap<string, SessionBackgroundJobs>,
  presenting = false,
  keep?: string
): TownSession[] {
  const rows = sessions
    .filter(session => session.mode === 'code' && isListed(session))
    .map(session => ({
      session,
      state: deriveTaskAgentState(session, statuses.get(session.id), background?.get(session.id)),
    }))
    .sort(
      (a, b) =>
        Number(LIVE_STATES.has(b.state)) - Number(LIVE_STATES.has(a.state)) ||
        b.session.updatedAt.localeCompare(a.session.updatedAt)
    )
    .map(({ session, state }) => ({ id: session.id, session, state }));
  return capped(rows, TOWN_MAX_SESSIONS, keep).map(({ session, state }, index) => ({
    id: session.id,
    title: presenting ? `Session ${index + 1}` : pageTitle(session.title, 'Untitled session'),
    project: presenting
      ? ''
      : withoutEmails(session.project?.name.split(/[\\/]/).filter(Boolean).pop() ?? '').slice(0, 200),
    state,
  }));
}

/** This app's chats as the page draws them, newest first. `presenting` hides the titles. */
export function townChats(sessions: readonly ChatSessionSummary[], presenting = false, keep?: string): TownChat[] {
  const chats = sessions
    .filter(session => session.mode === 'chat' && isListed(session))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return capped(chats, TOWN_MAX_CHATS, keep).map(({ id, title }, index) => ({
    id,
    title: presenting ? `Chat ${index + 1}` : pageTitle(title, 'Untitled chat'),
  }));
}

/** The account's artifacts as the page draws them, in the order given. `presenting` hides the titles. */
export function townArtifacts(
  artifacts: readonly ChatArtifactSummary[],
  sessions: readonly ChatSessionSummary[],
  presenting = false,
  keep?: ChatArtifactSummary
): TownArtifact[] {
  const open = new Set(sessions.filter(isListed).map(session => session.id));
  const rows = keep && !artifacts.some(artifact => artifact.id === keep.id) ? [...artifacts, keep] : artifacts;
  return capped(rows, TOWN_MAX_ARTIFACTS, keep?.id).map(({ id, title, type, desktopSessionId }, index) => ({
    id,
    title: presenting ? `Artifact ${index + 1}` : pageTitle(title, 'Untitled artifact'),
    type: type.slice(0, 64),
    sessionId: desktopSessionId && open.has(desktopSessionId) ? desktopSessionId : null,
  }));
}

/** How the page names a session it is asked to show, or null for one it is never sent. */
export function townTargetOf(
  session: Pick<ChatSessionSummary, 'id' | 'mode' | 'archived' | 'temporary' | 'importOrigin'>
): TownTarget | null {
  const { id, mode, temporary } = session;
  if (!isListed(session) || temporary || (mode !== 'code' && mode !== 'chat')) return null;
  return { type: mode === 'code' ? 'session' : 'chat', id };
}

/** The first `max` rows, giving up the last place to the row `keep` names when the cut would drop it. */
function capped<T extends { id: string }>(rows: readonly T[], max: number, keep?: string): T[] {
  const shown = rows.slice(0, max);
  const cut = keep === undefined ? undefined : rows.slice(max).find(row => row.id === keep);
  return cut ? [...shown.slice(0, max - 1), cut] : shown;
}

/** The account as the page may know it. A username can be an email, so one that looks like it is not used. */
export function townUser(user: DesktopUser | undefined): TownUser {
  const name = [user?.nickname, user?.username].find(candidate => candidate?.trim() && !candidate.includes('@'));
  return { id: user?.id ?? '', name: name?.trim() ?? 'You', isAdmin: user?.isAdmin === true };
}
