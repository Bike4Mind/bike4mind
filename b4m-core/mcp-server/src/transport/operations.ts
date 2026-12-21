import type { OperationId } from '@bike4mind/sdk';

export interface OperationDef {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  /** Set when the route has a contract in `@bike4mind/sdk`; the stdio transport then sends it through the SDK. */
  sdkOperationId?: OperationId;
}

const PAGE = '/api/v1/published-pages/{public_id}';
const LAKE = '/api/v1/data-lakes/{id}';
const BOB = '/api/premium-bob';

/**
 * Every route a tool can reach. apps/client/server/__tests__/mcpOperationScopeGate.test.ts runs each entry through
 * the route's real middleware chain with an MCP key, so a new entry must name a route that declares a scope the key
 * can hold, or be ledgered there with a reason.
 */
export const OPERATIONS = {
  listWhatsNew: { method: 'GET', path: '/api/v1/whats-new', sdkOperationId: 'listWhatsNew' },
  listModels: { method: 'GET', path: '/api/v1/models', sdkOperationId: 'listModels' },
  getMe: { method: 'GET', path: '/api/v1/me', sdkOperationId: 'getMe' },
  getCreditBalance: { method: 'GET', path: '/api/v1/credits', sdkOperationId: 'getCreditBalance' },
  publishArtifact: { method: 'POST', path: '/api/v1/artifacts/{id}/publish', sdkOperationId: 'publishArtifact' },
  republishArtifact: { method: 'POST', path: '/api/v1/artifacts/{id}/republish', sdkOperationId: 'republishArtifact' },
  listPublishedPages: { method: 'GET', path: '/api/v1/published-pages', sdkOperationId: 'listPublishedPages' },
  createPublishedPageUpload: {
    method: 'POST',
    path: '/api/v1/published-pages/uploads',
    sdkOperationId: 'createPublishedPageUpload',
  },
  finalizePublishedPage: {
    method: 'POST',
    path: '/api/v1/published-pages/uploads/{draft_id}/finalize',
    sdkOperationId: 'finalizePublishedPage',
  },
  getPublishedPage: { method: 'GET', path: PAGE, sdkOperationId: 'getPublishedPage' },
  updatePublishedPage: { method: 'PATCH', path: PAGE, sdkOperationId: 'updatePublishedPage' },
  deletePublishedPage: { method: 'DELETE', path: PAGE, sdkOperationId: 'deletePublishedPage' },
  restorePublishedPageVersion: {
    method: 'POST',
    path: `${PAGE}/restore`,
    sdkOperationId: 'restorePublishedPageVersion',
  },
  listPublishedPageShareLinks: {
    method: 'GET',
    path: `${PAGE}/share-links`,
    sdkOperationId: 'listPublishedPageShareLinks',
  },
  createPublishedPageShareLink: {
    method: 'POST',
    path: `${PAGE}/share-links`,
    sdkOperationId: 'createPublishedPageShareLink',
  },
  revokePublishedPageShareLink: {
    method: 'DELETE',
    path: `${PAGE}/share-links/{link_id}`,
    sdkOperationId: 'revokePublishedPageShareLink',
  },
  listPublishedPageComments: { method: 'GET', path: `${PAGE}/comments`, sdkOperationId: 'listPublishedPageComments' },
  listPublishedPageCommentInbox: {
    method: 'GET',
    path: '/api/v1/published-pages/comments',
    sdkOperationId: 'listPublishedPageCommentInbox',
  },
  createPublishedPageComment: {
    method: 'POST',
    path: `${PAGE}/comments`,
    sdkOperationId: 'createPublishedPageComment',
  },
  updatePublishedPageComment: {
    method: 'PATCH',
    path: `${PAGE}/comments/{comment_id}`,
    sdkOperationId: 'updatePublishedPageComment',
  },
  deletePublishedPageComment: {
    method: 'DELETE',
    path: `${PAGE}/comments/{comment_id}`,
    sdkOperationId: 'deletePublishedPageComment',
  },
  // Owner read of any page's files, public or not: a 303 to a short-lived signed URL.
  downloadPublishedPageFile: {
    method: 'GET',
    path: `${PAGE}/files/download`,
    sdkOperationId: 'downloadPublishedPageFile',
  },
  // A publish above the key's exposure ceiling, waiting for its owner (the `confirmation` job kind).
  getMcpConfirmation: {
    method: 'GET',
    path: '/api/v1/mcp-confirmations/{id}',
    sdkOperationId: 'getMcpConfirmation',
  },
  withdrawMcpConfirmation: {
    method: 'DELETE',
    path: '/api/v1/mcp-confirmations/{id}',
    sdkOperationId: 'withdrawMcpConfirmation',
  },
  listDataLakes: { method: 'GET', path: '/api/v1/data-lakes', sdkOperationId: 'listDataLakes' },
  searchDataLake: { method: 'POST', path: '/api/v1/data-lakes/{id}/search', sdkOperationId: 'searchDataLake' },
  listSessions: { method: 'GET', path: '/api/v1/sessions', sdkOperationId: 'listSessions' },
  searchSessions: { method: 'POST', path: '/api/v1/sessions/semantic-search', sdkOperationId: 'searchSessions' },
  getSessionById: { method: 'GET', path: '/api/v1/sessions/{id}', sdkOperationId: 'getSessionById' },
  listSessionQuests: { method: 'GET', path: '/api/v1/sessions/{id}/quests', sdkOperationId: 'listSessionQuests' },
  listArtifacts: { method: 'GET', path: '/api/v1/artifacts', sdkOperationId: 'listArtifacts' },
  searchArtifacts: { method: 'GET', path: '/api/v1/artifacts/search', sdkOperationId: 'searchArtifacts' },
  getArtifact: { method: 'GET', path: '/api/v1/artifacts/{id}', sdkOperationId: 'getArtifact' },
  getArtifactVersion: {
    method: 'GET',
    path: '/api/v1/artifacts/{id}/versions/{version}',
    sdkOperationId: 'getArtifactVersion',
  },
  // generate_image and the `image_job` job kind.
  createImageJob: { method: 'POST', path: '/api/v1/image-jobs', sdkOperationId: 'createImageJob' },
  getImageJob: { method: 'GET', path: '/api/v1/image-jobs/{id}', sdkOperationId: 'getImageJob' },
  cancelImageJob: { method: 'POST', path: '/api/v1/image-jobs/{id}/cancel', sdkOperationId: 'cancelImageJob' },
  // send_message and the `chat_reply` job kind. Stdio starts the turn with createSessionTurn, hosted with sendChatMessage.
  sendChatMessage: { method: 'POST', path: '/api/chat', sdkOperationId: 'sendChatMessage' },
  createSessionTurn: { method: 'POST', path: '/api/v1/turns', sdkOperationId: 'createSessionTurn' },
  getClientConfig: { method: 'GET', path: '/api/v1/client-config', sdkOperationId: 'getClientConfig' },
  getQuest: { method: 'GET', path: '/api/v1/quests/{id}', sdkOperationId: 'getQuest' },
  stopQuest: { method: 'POST', path: '/api/v1/quests/{id}/stop', sdkOperationId: 'stopQuest' },
  listMySkills: { method: 'GET', path: '/api/v1/skills/mine', sdkOperationId: 'listMySkills' },
  getSkill: { method: 'GET', path: '/api/v1/skills/{id}', sdkOperationId: 'getSkill' },
  updateSkill: { method: 'PUT', path: '/api/v1/skills/{id}', sdkOperationId: 'updateSkill' },
  listMySkillMarketListings: {
    method: 'GET',
    path: '/api/v1/skills/market/listings/mine',
    sdkOperationId: 'listMySkillMarketListings',
  },
  submitSkillMarketListingVersion: {
    method: 'POST',
    path: '/api/v1/skills/market/listings/{id}/versions',
    sdkOperationId: 'submitSkillMarketListingVersion',
  },
  // The opt-in toolsets (OPT_IN_TOOLSETS in toolsets.ts).
  synthesizeSpeech: { method: 'POST', path: '/api/ai/tts', sdkOperationId: 'synthesizeSpeech' },
  generateSoundEffect: { method: 'POST', path: '/api/ai/sound-effects', sdkOperationId: 'generateSoundEffect' },
  createArtifact: { method: 'POST', path: '/api/v1/artifacts', sdkOperationId: 'createArtifact' },
  updateArtifact: { method: 'PATCH', path: '/api/v1/artifacts/{id}', sdkOperationId: 'updateArtifact' },
  createSession: { method: 'POST', path: '/api/v1/sessions', sdkOperationId: 'createSession' },
  updateSession: { method: 'PUT', path: '/api/sessions/{id}', sdkOperationId: 'updateSession' },
  cloneSession: { method: 'POST', path: '/api/v1/sessions/{id}/clone', sdkOperationId: 'cloneSession' },
  deleteSession: { method: 'DELETE', path: '/api/sessions/{id}', sdkOperationId: 'deleteSession' },
  listFiles: { method: 'GET', path: '/api/v1/files', sdkOperationId: 'listFiles' },
  getFile: { method: 'GET', path: '/api/v1/files/{id}', sdkOperationId: 'getFile' },
  createFileUpload: { method: 'POST', path: '/api/v1/files', sdkOperationId: 'createFileUpload' },
  listProjects: { method: 'GET', path: '/api/v1/projects', sdkOperationId: 'listProjects' },
  getProject: { method: 'GET', path: '/api/v1/projects/{id}', sdkOperationId: 'getProject' },
  createProject: { method: 'POST', path: '/api/v1/projects', sdkOperationId: 'createProject' },
  listFunctions: { method: 'GET', path: '/api/v1/functions', sdkOperationId: 'listFunctions' },
  getFunction: { method: 'GET', path: '/api/v1/functions/{id}', sdkOperationId: 'getFunction' },
  // call_function and the `function_call` job kind.
  invokeFunction: { method: 'POST', path: '/api/v1/functions/{id}/invoke', sdkOperationId: 'invokeFunction' },
  getFunctionCall: { method: 'GET', path: '/api/v1/functions/calls/{call_id}', sdkOperationId: 'getFunctionCall' },
  cancelFunctionCall: {
    method: 'POST',
    path: '/api/v1/functions/calls/{call_id}/cancel',
    sdkOperationId: 'cancelFunctionCall',
  },
  // The `functions_author` toolset.
  createFunction: { method: 'POST', path: '/api/v1/functions', sdkOperationId: 'createFunction' },
  listAuthoredFunctions: { method: 'GET', path: '/api/v1/functions/mine', sdkOperationId: 'listAuthoredFunctions' },
  getAuthoredFunction: {
    method: 'GET',
    path: '/api/v1/functions/{id}/source',
    sdkOperationId: 'getAuthoredFunction',
  },
  saveFunctionCode: { method: 'PUT', path: '/api/v1/functions/{id}/code', sdkOperationId: 'saveFunctionCode' },
  updateFunction: { method: 'PATCH', path: '/api/v1/functions/{id}', sdkOperationId: 'updateFunction' },
  // An MCP key's delete waits for the owner (the `confirmation` job kind).
  deleteFunction: { method: 'DELETE', path: '/api/v1/functions/{id}', sdkOperationId: 'deleteFunction' },
  setFunctionExamples: {
    method: 'PUT',
    path: '/api/v1/functions/{id}/examples',
    sdkOperationId: 'setFunctionExamples',
  },
  runFunctionTests: { method: 'POST', path: '/api/v1/functions/{id}/test-runs', sdkOperationId: 'runFunctionTests' },
  pinFunctionData: { method: 'POST', path: '/api/v1/functions/{id}/data', sdkOperationId: 'pinFunctionData' },
  unpinFunctionData: {
    method: 'DELETE',
    path: '/api/v1/functions/{id}/data/{name}',
    sdkOperationId: 'unpinFunctionData',
  },
  setFunctionSources: { method: 'PUT', path: '/api/v1/functions/{id}/sources', sdkOperationId: 'setFunctionSources' },
  promoteFunction: { method: 'POST', path: '/api/v1/functions/{id}/promote', sdkOperationId: 'promoteFunction' },
  getFunctionShare: { method: 'GET', path: '/api/v1/functions/{id}/share', sdkOperationId: 'getFunctionShare' },
  shareFunction: { method: 'PUT', path: '/api/v1/functions/{id}/share', sdkOperationId: 'shareFunction' },
  unshareFunction: { method: 'DELETE', path: '/api/v1/functions/{id}/share', sdkOperationId: 'unshareFunction' },
  findFunctionRecipient: {
    method: 'GET',
    path: '/api/v1/functions/{id}/recipient',
    sdkOperationId: 'findFunctionRecipient',
  },
  // add_to_lake and the `lake_file` job kind; an MCP key's add to a shared lake waits for the owner.
  addDataLakeFile: { method: 'POST', path: `${LAKE}/files/{file_id}`, sdkOperationId: 'addDataLakeFile' },
  getDataLakeFile: { method: 'GET', path: `${LAKE}/files/{file_id}`, sdkOperationId: 'getDataLakeFile' },
  // get_usage.
  listCreditTransactions: {
    method: 'GET',
    path: '/api/v1/credits/transactions',
    sdkOperationId: 'listCreditTransactions',
  },
  // The `agents` toolset and the `agent_run` job kind.
  listAgents: { method: 'GET', path: '/api/v1/agents', sdkOperationId: 'listAgents' },
  startAgentExecution: { method: 'POST', path: '/api/v1/agent-executions', sdkOperationId: 'startAgentExecution' },
  getAgentExecution: { method: 'GET', path: '/api/v1/agent-executions/{id}', sdkOperationId: 'getAgentExecution' },
  cancelAgentExecution: {
    method: 'POST',
    path: '/api/v1/agent-executions/{id}/cancel',
    sdkOperationId: 'cancelAgentExecution',
  },
  // The `bob` toolset and the `bob_run`/`bob_compare` job kinds. A deployment may not serve these routes; the hosted
  // transport then answers 501. The three GETs on bob-run differ only by query (`id`, `list=recent`, `quota`).
  startBobRun: { method: 'POST', path: `${BOB}/bob-run` },
  getBobRun: { method: 'GET', path: `${BOB}/bob-run` },
  listBobReports: { method: 'GET', path: `${BOB}/bob-run` },
  getBobQuota: { method: 'GET', path: `${BOB}/bob-run` },
  startBobComparison: { method: 'POST', path: `${BOB}/bob-compare` },
  getBobComparison: { method: 'GET', path: `${BOB}/bob-compare` },
  recheckBob: { method: 'POST', path: `${BOB}/bob-recheck` },
  listDataLakeResearchConfigs: {
    method: 'GET',
    path: `${LAKE}/research/configs`,
    sdkOperationId: 'listDataLakeResearchConfigs',
  },
  createDataLakeResearchConfig: {
    method: 'POST',
    path: `${LAKE}/research/configs`,
    sdkOperationId: 'createDataLakeResearchConfig',
  },
  updateDataLakeResearchConfig: {
    method: 'PATCH',
    path: `${LAKE}/research/configs/{config_id}`,
    sdkOperationId: 'updateDataLakeResearchConfig',
  },
  deleteDataLakeResearchConfig: {
    method: 'DELETE',
    path: `${LAKE}/research/configs/{config_id}`,
    sdkOperationId: 'deleteDataLakeResearchConfig',
  },
  moveDataLakeResearchSite: {
    method: 'POST',
    path: `${LAKE}/research/configs/{config_id}/sites`,
    sdkOperationId: 'moveDataLakeResearchSite',
  },
  // run_research and the `research_run` job kind.
  startDataLakeResearchRun: {
    method: 'POST',
    path: `${LAKE}/research/runs`,
    sdkOperationId: 'startDataLakeResearchRun',
  },
  listDataLakeResearchRuns: {
    method: 'GET',
    path: `${LAKE}/research/runs`,
    sdkOperationId: 'listDataLakeResearchRuns',
  },
  getDataLakeResearchRun: {
    method: 'GET',
    path: `${LAKE}/research/runs/{run_id}`,
    sdkOperationId: 'getDataLakeResearchRun',
  },
  listDataLakeProposals: { method: 'GET', path: `${LAKE}/proposals`, sdkOperationId: 'listDataLakeProposals' },
  decideDataLakeProposal: {
    method: 'POST',
    path: `${LAKE}/proposals/{proposal_id}`,
    sdkOperationId: 'decideDataLakeProposal',
  },
  getDataLakeConfigHistory: {
    method: 'GET',
    path: `${LAKE}/config-history`,
    sdkOperationId: 'getDataLakeConfigHistory',
  },
  undoDataLakeConfigChange: {
    method: 'POST',
    path: `${LAKE}/config-history/{event_id}/undo`,
    sdkOperationId: 'undoDataLakeConfigChange',
  },
} as const satisfies Record<string, OperationDef>;

export type OperationName = keyof typeof OPERATIONS;
