import { z } from 'zod';
import type { ChatSessionSummary } from './chat';

/**
 * Bike4Mind projects as the Chat sidebar sees them: the same objects as on web, in the same
 * account, listed through GET /api/v1/projects. Not Code's project folders (ChatProject), which
 * are a different thing that only shares the word; the two never meet, since the sidebar is drawn
 * per mode.
 */
export interface WebProject {
  id: string;
  name: string;
  /** Server notebook ids, which is what a web chat is to the server; see webNotebookIdOf. */
  sessionIds: string[];
}

/** The catalog main keeps per account, pushed to the renderer whole. See main/chat/ProjectCatalog.ts. */
export type WebProjectsState =
  { status: 'off' } | { status: 'loading' } | { status: 'error' } | { status: 'ready'; projects: WebProject[] };

/** One project on the wire (b4m-core/common/src/schemas/projectPublic.ts ProjectResourceSchema). */
export const projectResourceSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  session_ids: z.array(z.string()),
});

export const listProjectsResponseSchema = z.object({
  data: z.array(projectResourceSchema),
  next_cursor: z.string().nullable(),
});

export function toWebProject(resource: z.infer<typeof projectResourceSchema>): WebProject {
  return { id: resource.id, name: resource.name, sessionIds: resource.session_ids };
}

export const createWebProjectRequestSchema = z.object({
  name: z.string().trim().min(1).max(200),
  /** A chat to add to the new project, by Desktop session id. */
  sessionId: z.string().min(1).optional(),
});
export type CreateWebProjectRequest = z.infer<typeof createWebProjectRequestSchema>;

export const webProjectMembershipRequestSchema = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
});
export type WebProjectMembershipRequest = z.infer<typeof webProjectMembershipRequestSchema>;

/** The explainer used by the Projects header tooltip, the submenu and the New project dialog. */
export const PROJECTS_EXPLAINER = 'Projects are shared on Bike4Mind web and give replies their files and instructions.';

type WebChatFields = Pick<ChatSessionSummary, 'mode' | 'importOrigin' | 'orchestrate'>;

/**
 * The server notebook a chat is, when it can be in a project: a web chat that nothing has
 * continued locally. A chat on this computer or a local copy has none, so it cannot join one.
 * The row-level check behind "Only web chats can join a project"; main re-checks the full
 * isLinkedWebSession (which reads the messages) before it sends a turn's project.
 */
export function webNotebookIdOf(session: WebChatFields): string | undefined {
  const origin = session.importOrigin;
  if (origin?.kind !== 'b4m-web' || origin.forkedAt) return undefined;
  if (session.mode !== 'chat' || session.orchestrate) return undefined;
  return origin.sourceId;
}

/** Notebook id to the project holding it. A notebook in two projects goes with the first listed. */
export function projectByNotebook(projects: readonly WebProject[]): ReadonlyMap<string, WebProject> {
  const byNotebook = new Map<string, WebProject>();
  for (const project of projects) {
    for (const notebookId of project.sessionIds) if (!byNotebook.has(notebookId)) byNotebook.set(notebookId, project);
  }
  return byNotebook;
}
