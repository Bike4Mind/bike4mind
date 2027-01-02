import type { ChatSessionMode, ChatSessionStatus, ChatSessionSummary, SessionBackgroundJobs } from '@shared/chat';
import { alertableSessions, rootSessionOf } from '@shared/needsYou';
import { pendingDecisionOf } from '@shared/orchestration';
import { projectByNotebook, webNotebookIdOf, type WebProject } from '@shared/webProjects';
import { summaryHostId } from '../../host/sessionDirectory';
import { projectGroupKey, projectGroupOf } from '../grouping';

/**
 * The Agents place's board: every session the dock badge counts (needsYouBadgeCount), then the running
 * ones, which no badge counts. The rail badge, the dock badge and the rows outside Running are always
 * the same number. A session counts while it is parked on the user ('needs-action') or has a finished
 * reply nobody has opened yet (`unreadReplies`; the status map reads that as 'done', see shownStatus).
 * Opening the session clears either.
 */

export type BoardGroupKey = 'waiting' | 'failed' | 'finished' | 'running';

export const BOARD_GROUP_LABEL: Record<BoardGroupKey, string> = {
  waiting: 'Waiting on you',
  failed: 'Failed',
  finished: 'Finished',
  running: 'Running',
};

/** Blocked work first, then turns that broke, then replies that only need reading, then work that needs nothing. */
const GROUP_ORDER: readonly BoardGroupKey[] = ['waiting', 'failed', 'finished', 'running'];

export const WAITING_FALLBACK_DETAIL = 'Waiting for your approval or answer';
export const FAILED_FALLBACK_DETAIL = 'The last turn ended with an error';

/** The sidebar project a session falls in: a folder on a host, or a Bike4Mind project. */
export interface BoardProject {
  key: string;
  name: string;
  /** Absent for a Bike4Mind project, which has no folder. */
  directory?: string;
}

export interface BoardEntry {
  id: string;
  title: string;
  mode: ChatSessionMode;
  group: BoardGroupKey;
  project?: BoardProject;
  /** The decision asked, the last reply's excerpt or the background command; absent when there is none. */
  detail?: string;
  /** "Agent of <root>" or "Side chat of <root>" for a session another one started. */
  context?: string;
  updatedAt: string;
  /** Set on a waiting entry: where a worker's question to the user comes from (pendingDecisionsOf). */
  workerTask?: ChatSessionSummary['workerTask'];
}

export interface BoardProjectGroup {
  /** Absent for the sessions under no project. */
  project?: BoardProject;
  entries: BoardEntry[];
}

export interface BoardGroup {
  key: BoardGroupKey;
  label: string;
  /** Newest first, whatever the project. */
  entries: BoardEntry[];
  /** The same entries by project, newest project first; those under none come last. */
  projects: BoardProjectGroup[];
}

function groupOf(
  session: ChatSessionSummary,
  status: ChatSessionStatus | undefined,
  unread: boolean,
  jobs: SessionBackgroundJobs | undefined
): BoardGroupKey | undefined {
  if (unread) return session.lastOutcome === 'failed' ? 'failed' : 'finished';
  if (status === 'needs-action') return 'waiting';
  return status === 'processing' || (jobs && jobs.running > 0) ? 'running' : undefined;
}

function detailOf(
  session: ChatSessionSummary,
  group: BoardGroupKey,
  status: ChatSessionStatus | undefined,
  jobs: SessionBackgroundJobs | undefined
): string | undefined {
  if (group === 'waiting') return pendingDecisionOf(session.workerTask)?.question.question ?? WAITING_FALLBACK_DETAIL;
  // The last snippet belongs to the reply before the one being written, so a running turn quotes nothing.
  if (group === 'running') return status !== 'processing' && jobs ? `In the background: ${jobs.label}` : undefined;
  const snippet = session.lastSnippet?.trim();
  if (snippet) return snippet;
  return group === 'failed' ? FAILED_FALLBACK_DETAIL : undefined;
}

function rootOf(session: ChatSessionSummary, sessions: readonly ChatSessionSummary[]): ChatSessionSummary {
  if (!session.origin) return session;
  const rootId = rootSessionOf(sessions, session.id);
  return sessions.find(candidate => candidate.id === rootId) ?? session;
}

function contextOf(session: ChatSessionSummary, root: ChatSessionSummary): string | undefined {
  if (!session.origin || root.id === session.id) return undefined;
  const rootTitle = root.title.trim() || 'Untitled session';
  return `${session.origin.kind === 'side-chat' ? 'Side chat' : 'Agent'} of ${rootTitle}`;
}

/** Must stay in step with groupSessions (../grouping.ts), so a session is under one project everywhere. */
function projectOf(
  session: ChatSessionSummary,
  webProjectOf: ReadonlyMap<string, WebProject>
): BoardProject | undefined {
  const notebookId = webNotebookIdOf(session);
  const webProject = notebookId === undefined ? undefined : webProjectOf.get(notebookId);
  if (webProject) return { key: `web:${webProject.id}`, name: webProject.name };
  if (!session.project) return undefined;
  const { directory, name } = projectGroupOf(session.project);
  return { key: projectGroupKey(summaryHostId(session), directory), name, directory };
}

function byProject(entries: readonly BoardEntry[]): BoardProjectGroup[] {
  const groups = new Map<string, BoardProjectGroup>();
  const loose: BoardEntry[] = [];
  for (const entry of entries) {
    const { project } = entry;
    if (!project) {
      loose.push(entry);
      continue;
    }
    const group = groups.get(project.key);
    if (group) group.entries.push(entry);
    else groups.set(project.key, { project, entries: [entry] });
  }
  return [...groups.values(), ...(loose.length > 0 ? [{ entries: loose }] : [])];
}

const NO_JOBS: ReadonlyMap<string, SessionBackgroundJobs> = new Map();

/** The board's groups in order, newest first within each; groups with nothing in them are left out. */
export function agentsBoard(
  sessions: readonly ChatSessionSummary[],
  statuses: ReadonlyMap<string, ChatSessionStatus>,
  unreadReplies: ReadonlySet<string>,
  background: ReadonlyMap<string, SessionBackgroundJobs> = NO_JOBS,
  webProjects: readonly WebProject[] = []
): BoardGroup[] {
  const alertable = alertableSessions(sessions, 'all');
  const webProjectOf = projectByNotebook(webProjects);
  const entries = sessions
    .flatMap((session): BoardEntry[] => {
      if (!alertable.has(session.id)) return [];
      const status = statuses.get(session.id);
      const jobs = background.get(session.id);
      const group = groupOf(session, status, unreadReplies.has(session.id), jobs);
      if (!group) return [];
      const root = rootOf(session, sessions);
      const detail = detailOf(session, group, status, jobs);
      const context = contextOf(session, root);
      // The sidebar draws an agent under its root, even when it works in a worktree of its own.
      const project = projectOf(root, webProjectOf) ?? projectOf(session, webProjectOf);
      const entry: BoardEntry = {
        id: session.id,
        title: session.title.trim() || 'Untitled session',
        mode: session.mode,
        group,
        ...(project ? { project } : {}),
        ...(detail ? { detail } : {}),
        ...(context ? { context } : {}),
        updatedAt: session.updatedAt,
        ...(group === 'waiting' && session.workerTask ? { workerTask: session.workerTask } : {}),
      };
      return [entry];
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return GROUP_ORDER.map(key => {
    const grouped = entries.filter(entry => entry.group === key);
    return { key, label: BOARD_GROUP_LABEL[key], entries: grouped, projects: byProject(grouped) };
  }).filter(group => group.entries.length > 0);
}
