import type { IpcMain } from 'electron';
import type { ChatSession } from '@shared/chat';
import { IPC_CHANNELS } from '@shared/ipc';
import { isLinkedWebSession } from '@shared/webLinkedChat';
import { createWebProjectRequestSchema, webProjectMembershipRequestSchema } from '@shared/webProjects';
import type { ProjectCatalog } from './ProjectCatalog';

export interface WebProjectsIpcDeps {
  catalog: Pick<ProjectCatalog, 'getState' | 'refresh' | 'create' | 'add' | 'remove'>;
  getSession: (sessionId: string) => Promise<ChatSession | null>;
  /** Opens `{web}/projects/{id}` in the default browser; see handoff/index.ts. */
  openProjectOnWeb: (projectId: string) => Promise<void>;
  logger: { warn: (line: string) => void };
}

/** Server ids are ObjectId hex in practice; anything outside this never reaches a URL. */
const PROJECT_ID = /^[A-Za-z0-9_-]{1,64}$/;

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The server notebook behind a Desktop session, when it is a web chat that can be in a project.
 * Read from the stored session, not the renderer, so a local chat or local copy never reaches the
 * projects API whatever the renderer sends.
 */
export async function notebookIdForProject(
  getSession: WebProjectsIpcDeps['getSession'],
  sessionId: string
): Promise<string | null> {
  const session = await getSession(sessionId);
  if (!session || !isLinkedWebSession(session)) return null;
  return session.importOrigin?.sourceId ?? null;
}

export function registerWebProjectsIpc(ipc: Pick<IpcMain, 'handle'>, deps: WebProjectsIpcDeps): void {
  ipc.handle(IPC_CHANNELS.webProjectsGetState, () => deps.catalog.getState());

  ipc.handle(IPC_CHANNELS.webProjectsRefresh, async () => {
    await deps.catalog.refresh();
    return deps.catalog.getState();
  });

  ipc.handle(IPC_CHANNELS.webProjectsCreate, async (_event, raw: unknown): Promise<string | null> => {
    const request = createWebProjectRequestSchema.safeParse(raw);
    if (!request.success) return null;
    try {
      const notebookId = request.data.sessionId
        ? await notebookIdForProject(deps.getSession, request.data.sessionId)
        : undefined;
      if (notebookId === null) return null;
      return (await deps.catalog.create(request.data.name, notebookId)).id;
    } catch (error: unknown) {
      deps.logger.warn(`PROJECTS: could not create a project: ${describe(error)}`);
      return null;
    }
  });

  const membership =
    (verb: 'add' | 'remove') =>
    async (_event: unknown, raw: unknown): Promise<boolean> => {
      const request = webProjectMembershipRequestSchema.safeParse(raw);
      if (!request.success || !PROJECT_ID.test(request.data.projectId)) return false;
      try {
        const notebookId = await notebookIdForProject(deps.getSession, request.data.sessionId);
        if (!notebookId) return false;
        await deps.catalog[verb](request.data.projectId, notebookId);
        return true;
      } catch (error: unknown) {
        deps.logger.warn(`PROJECTS: could not ${verb} a chat: ${describe(error)}`);
        return false;
      }
    };
  ipc.handle(IPC_CHANNELS.webProjectsAdd, membership('add'));
  ipc.handle(IPC_CHANNELS.webProjectsRemove, membership('remove'));

  ipc.handle(IPC_CHANNELS.webProjectsOpenOnWeb, async (_event, projectId: unknown) => {
    if (typeof projectId !== 'string' || !PROJECT_ID.test(projectId)) return;
    await deps.openProjectOnWeb(projectId);
  });
}
