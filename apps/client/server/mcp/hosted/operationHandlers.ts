import { OPERATIONS, type OperationName } from '@bike4mind/mcp-server';
import { premiumApiRouteLoaders } from '@server/premium-generated/premiumApiRouteLoaders.generated';

/** A route's default export, typed loosely: next-connect routers take express types the dispatcher only shims. */
export type RouteModule = {
  default: (req: never, res: never) => unknown;
  /** Next's PageConfig; each route declares its own literal shape, so it is read structurally. */
  config?: { api?: Record<string, unknown> };
};
export type RouteLoader = () => Promise<RouteModule>;

// Next's default bodyParser.sizeLimit.
const DEFAULT_BODY_LIMIT = '1mb';
const UNITS: Record<string, number> = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 };

/**
 * The body limit Next would enforce for a route, in bytes, read from its `config.api.bodyParser.sizeLimit` with
 * the same 1024-based units; undefined when the route turns body parsing off.
 */
export function routeBodyLimit(route: Pick<RouteModule, 'config'>): number | undefined {
  const parser = route.config?.api?.bodyParser;
  if (parser === false) return undefined;
  const sizeLimit = parser && typeof parser === 'object' ? (parser as { sizeLimit?: unknown }).sizeLimit : undefined;
  const limit = typeof sizeLimit === 'number' || typeof sizeLimit === 'string' ? sizeLimit : DEFAULT_BODY_LIMIT;
  if (typeof limit === 'number') return limit;
  const match = /^\s*(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?\s*$/i.exec(limit);
  if (!match) throw new Error(`Unparseable bodyParser.sizeLimit: ${limit}`);
  return Math.floor(Number(match[1]) * UNITS[(match[2] ?? 'b').toLowerCase()]);
}

export const OPTIONAL_ROUTE = 'optional-route' as const;
export const STDIO_ONLY = 'stdio-only' as const;
export type HandlerEntry = RouteLoader | typeof OPTIONAL_ROUTE | typeof STDIO_ONLY | null;

/**
 * The route module each MCP operation dispatches to in-process. Keyed by the OPERATIONS map in
 * b4m-core/mcp-server/src/transport/operations.ts; `satisfies` fails the build when an operation is added there
 * without an entry here, and operationHandlers.test.ts pins each import to the file OPERATIONS[op].path names,
 * except sendChatMessage, which loads the in-process-only ./sendChatMessageRoute (the chat turn handler without the
 * deprecation headers).
 * `null` marks an operation whose route has not landed (PENDING_ROUTES in mcpOperationScopeGateLedger.ts).
 * OPTIONAL_ROUTE marks one served by an add-on route a deployment may not link (OPTIONAL_ROUTES there); it resolves
 * through the generated premiumApiRouteLoaders map by OPERATIONS[op].path.
 * STDIO_ONLY marks one only the stdio server calls, whose route runs outside this app (STDIO_ONLY_OPERATIONS there);
 * hosted answers 501.
 */
export const OPERATION_HANDLERS = {
  listWhatsNew: () => import('@pages/api/v1/whats-new'),
  listModels: () => import('@pages/api/v1/models'),
  getMe: () => import('@pages/api/v1/me'),
  getCreditBalance: () => import('@pages/api/v1/credits'),
  publishArtifact: () => import('@pages/api/v1/artifacts/[id]/publish'),
  republishArtifact: () => import('@pages/api/v1/artifacts/[id]/republish'),
  listPublishedPages: () => import('@pages/api/v1/published-pages/index'),
  listPublishedPageCommentInbox: () => import('@pages/api/v1/published-pages/comments'),
  createPublishedPageUpload: () => import('@pages/api/v1/published-pages/uploads/index'),
  finalizePublishedPage: () => import('@pages/api/v1/published-pages/uploads/[draft_id]/finalize'),
  getPublishedPage: () => import('@pages/api/v1/published-pages/[public_id]/index'),
  updatePublishedPage: () => import('@pages/api/v1/published-pages/[public_id]/index'),
  deletePublishedPage: () => import('@pages/api/v1/published-pages/[public_id]/index'),
  restorePublishedPageVersion: () => import('@pages/api/v1/published-pages/[public_id]/restore'),
  listPublishedPageShareLinks: () => import('@pages/api/v1/published-pages/[public_id]/share-links/index'),
  createPublishedPageShareLink: () => import('@pages/api/v1/published-pages/[public_id]/share-links/index'),
  revokePublishedPageShareLink: () => import('@pages/api/v1/published-pages/[public_id]/share-links/[link_id]'),
  listPublishedPageComments: () => import('@pages/api/v1/published-pages/[public_id]/comments/index'),
  createPublishedPageComment: () => import('@pages/api/v1/published-pages/[public_id]/comments/index'),
  updatePublishedPageComment: () => import('@pages/api/v1/published-pages/[public_id]/comments/[comment_id]'),
  deletePublishedPageComment: () => import('@pages/api/v1/published-pages/[public_id]/comments/[comment_id]'),
  downloadPublishedPageFile: () => import('@pages/api/v1/published-pages/[public_id]/files/download'),
  getMcpConfirmation: () => import('@pages/api/v1/mcp-confirmations/[id]/index'),
  withdrawMcpConfirmation: () => import('@pages/api/v1/mcp-confirmations/[id]/index'),
  listDataLakes: () => import('@pages/api/v1/data-lakes/index'),
  searchDataLake: () => import('@pages/api/v1/data-lakes/[id]/search'),
  listSessions: () => import('@pages/api/v1/sessions/index'),
  searchSessions: () => import('@pages/api/v1/sessions/semantic-search'),
  getSessionById: () => import('@pages/api/v1/sessions/[id]/index'),
  listSessionQuests: () => import('@pages/api/v1/sessions/[id]/quests'),
  listArtifacts: () => import('@pages/api/v1/artifacts/index'),
  searchArtifacts: () => import('@pages/api/v1/artifacts/search'),
  getArtifact: () => import('@pages/api/v1/artifacts/[id]/index'),
  getArtifactVersion: () => import('@pages/api/v1/artifacts/[id]/versions/[version]'),
  createImageJob: () => import('@pages/api/v1/image-jobs/index'),
  getImageJob: () => import('@pages/api/v1/image-jobs/[id]/index'),
  cancelImageJob: () => import('@pages/api/v1/image-jobs/[id]/cancel'),
  sendChatMessage: () => import('./sendChatMessageRoute'),
  createSessionTurn: STDIO_ONLY,
  getClientConfig: () => import('@pages/api/v1/client-config'),
  getQuest: () => import('@pages/api/v1/quests/[id]/index'),
  stopQuest: () => import('@pages/api/v1/quests/[id]/stop'),
  listMySkills: () => import('@pages/api/v1/skills/mine'),
  getSkill: () => import('@pages/api/v1/skills/[id]'),
  updateSkill: () => import('@pages/api/v1/skills/[id]'),
  listMySkillMarketListings: () => import('@pages/api/v1/skills/market/listings/mine'),
  submitSkillMarketListingVersion: () => import('@pages/api/v1/skills/market/listings/[id]/versions'),
  synthesizeSpeech: () => import('@pages/api/ai/tts'),
  generateSoundEffect: () => import('@pages/api/ai/sound-effects'),
  createArtifact: () => import('@pages/api/v1/artifacts/index'),
  updateArtifact: () => import('@pages/api/v1/artifacts/[id]/index'),
  createSession: () => import('@pages/api/v1/sessions/index'),
  updateSession: () => import('@pages/api/sessions/[id]/index'),
  cloneSession: () => import('@pages/api/v1/sessions/[id]/clone'),
  deleteSession: () => import('@pages/api/sessions/[id]/index'),
  listFiles: () => import('@pages/api/v1/files/index'),
  getFile: () => import('@pages/api/v1/files/[id]/index'),
  createFileUpload: () => import('@pages/api/v1/files/index'),
  listProjects: () => import('@pages/api/v1/projects/index'),
  getProject: () => import('@pages/api/v1/projects/[id]/index'),
  createProject: () => import('@pages/api/v1/projects/index'),
  listFunctions: () => import('@pages/api/v1/functions/index'),
  getFunction: () => import('@pages/api/v1/functions/[id]/index'),
  invokeFunction: () => import('@pages/api/v1/functions/[id]/invoke'),
  getFunctionCall: () => import('@pages/api/v1/functions/calls/[call_id]'),
  cancelFunctionCall: () => import('@pages/api/v1/functions/calls/[call_id]/cancel'),
  startBobRun: OPTIONAL_ROUTE,
  getBobRun: OPTIONAL_ROUTE,
  listBobReports: OPTIONAL_ROUTE,
  getBobQuota: OPTIONAL_ROUTE,
  startBobComparison: OPTIONAL_ROUTE,
  getBobComparison: OPTIONAL_ROUTE,
  recheckBob: OPTIONAL_ROUTE,
  listDataLakeResearchConfigs: () => import('@pages/api/v1/data-lakes/[id]/research/configs/index'),
  createDataLakeResearchConfig: () => import('@pages/api/v1/data-lakes/[id]/research/configs/index'),
  updateDataLakeResearchConfig: () => import('@pages/api/v1/data-lakes/[id]/research/configs/[config_id]'),
  deleteDataLakeResearchConfig: () => import('@pages/api/v1/data-lakes/[id]/research/configs/[config_id]'),
  moveDataLakeResearchSite: () => import('@pages/api/v1/data-lakes/[id]/research/configs/[config_id]/sites'),
  startDataLakeResearchRun: () => import('@pages/api/v1/data-lakes/[id]/research/runs/index'),
  listDataLakeResearchRuns: () => import('@pages/api/v1/data-lakes/[id]/research/runs/index'),
  getDataLakeResearchRun: () => import('@pages/api/v1/data-lakes/[id]/research/runs/[run_id]'),
  listDataLakeProposals: () => import('@pages/api/v1/data-lakes/[id]/proposals/index'),
  decideDataLakeProposal: () => import('@pages/api/v1/data-lakes/[id]/proposals/[proposal_id]'),
  getDataLakeConfigHistory: () => import('@pages/api/v1/data-lakes/[id]/config-history'),
  undoDataLakeConfigChange: () => import('@pages/api/v1/data-lakes/[id]/config-history/[event_id]/undo'),
  createFunction: () => import('@pages/api/v1/functions/index'),
  listAuthoredFunctions: () => import('@pages/api/v1/functions/mine'),
  getAuthoredFunction: () => import('@pages/api/v1/functions/[id]/source'),
  saveFunctionCode: () => import('@pages/api/v1/functions/[id]/code'),
  updateFunction: () => import('@pages/api/v1/functions/[id]/index'),
  deleteFunction: () => import('@pages/api/v1/functions/[id]/index'),
  setFunctionExamples: () => import('@pages/api/v1/functions/[id]/examples'),
  runFunctionTests: () => import('@pages/api/v1/functions/[id]/test-runs'),
  pinFunctionData: () => import('@pages/api/v1/functions/[id]/data/index'),
  unpinFunctionData: () => import('@pages/api/v1/functions/[id]/data/[name]'),
  setFunctionSources: () => import('@pages/api/v1/functions/[id]/sources'),
  promoteFunction: () => import('@pages/api/v1/functions/[id]/promote'),
  getFunctionShare: () => import('@pages/api/v1/functions/[id]/share'),
  shareFunction: () => import('@pages/api/v1/functions/[id]/share'),
  unshareFunction: () => import('@pages/api/v1/functions/[id]/share'),
  findFunctionRecipient: () => import('@pages/api/v1/functions/[id]/recipient'),
  addDataLakeFile: () => import('@pages/api/v1/data-lakes/[id]/files/[file_id]'),
  getDataLakeFile: () => import('@pages/api/v1/data-lakes/[id]/files/[file_id]'),
  listCreditTransactions: () => import('@pages/api/v1/credits/transactions'),
  listAgents: () => import('@pages/api/v1/agents/index'),
  startAgentExecution: () => import('@pages/api/v1/agent-executions/index'),
  getAgentExecution: () => import('@pages/api/v1/agent-executions/[id]/index'),
  cancelAgentExecution: () => import('@pages/api/v1/agent-executions/[id]/cancel'),
} as const satisfies Record<OperationName, HandlerEntry>;

/**
 * The loader for `operation`, or why there is none: `pending` (its route has not landed), `absent` (an optional
 * route this deployment does not serve) or `stdio-only` (not served in this process).
 */
export function resolveRouteLoader(
  operation: OperationName,
  handlers: Partial<Record<OperationName, HandlerEntry>> = OPERATION_HANDLERS,
  optionalRoutes: Readonly<Record<string, RouteLoader>> = premiumApiRouteLoaders
): RouteLoader | 'pending' | 'absent' | typeof STDIO_ONLY {
  const entry = handlers[operation];
  if (entry === STDIO_ONLY) return STDIO_ONLY;
  if (entry === OPTIONAL_ROUTE)
    return Object.hasOwn(optionalRoutes, OPERATIONS[operation].path)
      ? optionalRoutes[OPERATIONS[operation].path]
      : 'absent';
  return entry ?? 'pending';
}
