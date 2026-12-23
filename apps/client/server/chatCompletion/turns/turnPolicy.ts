import {
  ApiKeyScope,
  B4MLLMToolsList,
  ForbiddenError,
  HOSTED_MCP_DENIED_TOOL_NAMES,
  MEDIA_GENERATION_TOOL_NAMES,
  NOTEBOOK_NOT_OWNED_ERROR_CODE,
  NotFoundError,
  PROJECT_NOT_FOUND_ERROR_CODE,
  type ISessionOrigin,
} from '@bike4mind/common';
import { agentRepository } from '@bike4mind/database/models/ai/AgentModel';
import { fabFileRepository } from '@bike4mind/database/models/content/FabFileModel';
import { projectRepository } from '@bike4mind/database/models/content/ProjectModel';
import { sessionRepository } from '@bike4mind/database/models/auth/SessionModel';
import { apiKeyToolsDeniedFor } from '@bike4mind/server-utils/dataLakes/dataLakeScopes';
import { assertFilesReadScope } from '@bike4mind/server-utils/files/fileScopes';
import { holdsApiKeyScope } from '@bike4mind/server-utils/middlewares/apiKeyScopeGate';
import { premiumLlmToolNames } from '@bike4mind/server-utils/premiumLlmToolNames';
import { createSession } from '@bike4mind/services/sessionService';
import { assertProjectsReadScope } from '@server/projects/projectScopes';
import type { SessionTurnCaller } from './sessionTurnCore';

/**
 * The turn policy shared by `POST /api/chat` and `POST /api/v1/turns`: what an MCP key may do and how
 * a notebook is opened for a turn. Each route decides whether its caller is acting as an MCP key
 * (chat also treats an in-process hosted dispatch as one) and calls these when it is.
 *
 * Must stay off the Fargate-only graph (questProcessor, the Express app): /api/chat is a Lambda.
 */

/** Quest-body flags every MCP-key turn carries: no auto-offered tools, no user MCP servers, connectors or agents. */
export const MCP_KEY_TURN_FLAGS = { skipAutoOffers: true, disableUserIntegrations: true } as const;

/** An MCP key acts for its owner from outside the app, so it may write only to their own notebook. */
export async function assertMcpKeyOwnsNotebook(caller: Pick<SessionTurnCaller, 'user'>, sessionId: string) {
  const target = await sessionRepository.findById(sessionId);
  if (target?.userId !== caller.user.id) {
    throw new ForbiddenError('This notebook is not yours. Omit the notebook to start a new one.', {
      errorCode: NOTEBOOK_NOT_OWNED_ERROR_CODE,
    });
  }
}

/**
 * Admits a project for a turn before any of its instructions or files are read into context: an API key
 * needs projects:read, as on the projects API, plus files:read, without which ChatCompletionProcess
 * drops the project. The caller must be able to read the project. A missing, deleted or unreadable
 * project is one 404, so the answer does not reveal which ids exist.
 */
export async function assertTurnProjectReadable(
  caller: Pick<SessionTurnCaller, 'user' | 'apiKeyInfo' | 'logger'>,
  projectId: string
): Promise<void> {
  assertProjectsReadScope(caller);
  assertFilesReadScope(caller);
  const project = await projectRepository.shareable.findAccessibleById(caller.user, projectId);
  if (!project || project.deletedAt)
    throw new NotFoundError('Project not found', { errorCode: PROJECT_NOT_FOUND_ERROR_CODE });
}

/**
 * The tools a turn made with an MCP key is denied: the key's own scope gaps, the open-world set, and media generation
 * unless the key also holds ai:generate.
 */
export function mcpKeyDeniedTools(caller: Pick<SessionTurnCaller, 'apiKeyInfo'>, toolsOff: boolean): string[] {
  return [
    ...apiKeyToolsDeniedFor(caller),
    // Fast MCP turns also veto notebook-forced tools, including contributed tools.
    ...(toolsOff ? [...B4MLLMToolsList, ...premiumLlmToolNames] : []),
    ...HOSTED_MCP_DENIED_TOOL_NAMES,
    ...(holdsApiKeyScope(caller, [ApiKeyScope.AI_GENERATE]) ? [] : MEDIA_GENERATION_TOOL_NAMES),
  ];
}

/**
 * Notebook name for a session a turn route creates on the caller's behalf. The `API` prefix is
 * what makes an API-created notebook identifiable to a human scanning the notebook list; a signed-in
 * caller's new conversation is labelled as an ordinary new chat instead. ASCII only, UTC-stamped.
 */
function newNotebookName(isApiKey: boolean): string {
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
  return `${isApiKey ? 'API chat' : 'New chat'} - ${stamp} UTC`;
}

/** Opens a notebook for a turn; the caller deletes it if the turn is refused after this point. */
export async function createTurnNotebook(caller: SessionTurnCaller, origin: ISessionOrigin) {
  // The generated name is also the auto-name placeholder: the auto-naming worker skips a session
  // renamed in the last 10s unless its name is a placeholder, and a fast async turn lands inside that window.
  const name = newNotebookName(Boolean(caller.apiKeyInfo));
  return createSession(
    caller.user,
    { name, autoNamePlaceholder: name },
    {
      db: {
        sessions: sessionRepository,
        projects: projectRepository,
        fabFiles: fabFileRepository,
        agents: agentRepository,
      },
      logger: caller.logger,
    },
    { origin }
  );
}
