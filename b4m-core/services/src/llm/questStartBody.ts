/**
 * The quest-start request schema.
 *
 * Kept in its own leaf module (deps: zod + @bike4mind/common only) because
 * server-utils' utils/eventBus.ts needs it to type two event payloads,
 * and eventBus is imported by hundreds of API routes. Defining it in
 * ChatCompletionFeatures.ts instead would make every one of those routes trace
 * ChatCompletionProcess and the whole tool registry into its bundle, since
 * @vercel/nft follows files rather than used bindings.
 * Re-exported from ChatCompletionFeatures.ts, so the public surface is unchanged.
 * See services/src/index.closure.repo.test.ts.
 */
import { z } from 'zod';
import {
  MessageContentObject,
  ChatCompletionCreateInputSchema,
  DashboardParamsSchema,
  PromptMetaZodSchema,
  b4mLLMTools,
  ResearchModeParamsSchema,
  GenerateImageToolCallSchema,
  AudioGenerationToolCallSchema,
  PROMPT_TEXT_MAX,
  AuthOriginSchema,
  CLIENT_SURFACES,
  CreditHolderType,
  type AuthOrigin,
  DEEP_RESEARCH_MAX_DEPTH,
  DEEP_RESEARCH_MAX_DURATION_MIN,
  EnabledPlatformMcpConnectionsSchema,
  PublicLakeScopeSchema,
  QueuedCheapLaneAdmissionSchema,
} from '@bike4mind/common';

// Not strict: a body queued by an older server can still carry the retired QuestMaster fields
// (enableQuestMaster, questMaster, questMasterStartId, questAdmittedAs). They are stripped on
// parse and nothing reads them.
export const QuestStartBodySchema = z
  .object({
    userId: z.string(),
    sessionId: z.string(),
    questId: z.string(),
    message: z.string().min(1, 'Message cannot be empty'),
    messageFileIds: z.array(z.string()),
    historyCount: z.number(),
    fabFileIds: z.array(z.string()),
    params: ChatCompletionCreateInputSchema,
    dashboardParams: DashboardParamsSchema.optional(),
    enableMementos: z.boolean().optional(),
    enableArtifacts: z.boolean().optional(),
    /** See ChatCompletionInvokeParamsSchema.promptMode - must stay in sync with it. */
    promptMode: z.enum(['raw', 'grounded', 'surface']).optional(),
    /** See ChatCompletionInvokeParamsSchema.skipAutoOffers - must stay in sync with it. */
    skipAutoOffers: z.boolean().optional(),
    /** See ChatCompletionInvokeParamsSchema.disableUserIntegrations - must stay in sync with it. */
    disableUserIntegrations: z.boolean().optional(),
    /** See ChatCompletionInvokeParamsSchema.skipReplyChoices - must stay in sync with it. */
    skipReplyChoices: z.boolean().optional(),
    /** See ChatCompletionInvokeParamsSchema.deniedTools - must stay in sync with it. */
    deniedTools: z.array(z.string()).optional(),
    /**
     * How the turn was authenticated (see ToolContext.authOrigin). Like `apiKeyId`, server-set through
     * invoke()'s own argument, never a client body. Required on the parsed type so a door that builds
     * this body fails typecheck without it. A body with no origin (queued before the field existed)
     * gets `apiKey` when it carries `apiKeyId` and `internal` otherwise, matching executionTurnAuth
     * and the voice token.
     */
    authOrigin: AuthOriginSchema.optional(),
    /** Set by the authenticated door after admission. Legacy and internal turns may omit it. */
    cheapLaneAdmission: QueuedCheapLaneAdmissionSchema.optional(),
    /**
     * The `b4m_live_` key that authenticated the turn (see ToolContext.apiKeyId). Deliberately NOT
     * on ChatCompletionInvokeParamsSchema: that schema parses client bodies, so it reaches here only
     * through invoke()'s own server-set `apiKeyId` argument.
     */
    apiKeyId: z.string().optional(),
    /**
     * Whether that key bills its owner or an organization. Server-set like `apiKeyId`. No longer read by the spend
     * freeze check, which keeps the acting user for every key.
     */
    apiKeyBillingOwnerType: z.enum([CreditHolderType.User, CreditHolderType.Organization]).optional(),
    /**
     * The authenticating key lacks the admin scope, so the worker withholds the owner's admin role
     * on the user it reloads. Server-set like `apiKeyId`; absent means not withheld.
     */
    adminRoleWithheld: z.boolean().optional(),
    /** Server-derived files:read admission; legacy queued key turns fail closed when absent. */
    fileInputsAllowed: z.boolean().optional(),
    /**
     * The visit the turn was asked in, read from the visit cookie by the chat route, so the worker's
     * first_value names it. Server-set like `apiKeyId`, never from a client body; absent for a key or
     * non-browser turn. Any string: the route has checked its shape, and analytics must not fail a turn.
     */
    visitId: z.string().optional(),
    /**
     * The client the turn was sent from (resolveClientSurface), for usage analytics only. Server-set like
     * `visitId`; absent when the door does not know it.
     */
    client: z.enum(CLIENT_SURFACES).optional(),
    /** An impersonated session sent the turn, so it is not the user's own use. Server-set like `client`. */
    impersonated: z.boolean().optional(),
    /**
     * Server-set like `apiKeyId` (see requestPublicLakeScope): `all` turns off the follow filter on
     * unscoped lake reach for this turn. Absent keeps the follow filter (the web app's behaviour).
     */
    publicLakeScope: PublicLakeScopeSchema.optional(),
    /**
     * Server-set like `apiKeyId`: the organization whose team prompt applies when it is not the payer
     * (`organizationId`). Null applies no team prompt; absent follows the payer.
     */
    workingOrganizationId: z.string().nullish(),
    /** See ChatCompletionInvokeParamsSchema.systemPrompt - must stay in sync with it. */
    systemPrompt: z.string().max(PROMPT_TEXT_MAX).optional(),
    enableAgents: z.boolean().optional(),
    enableLattice: z.boolean().optional(),
    promptMeta: PromptMetaZodSchema,
    tools: z.array(z.union([b4mLLMTools, z.string()])).optional(),
    mcpServers: z.array(z.string()).optional(),
    /** See ChatCompletionInvokeParamsSchema.disabledMcpConnections - must stay in sync with it. */
    disabledMcpConnections: z.array(z.string()).optional(),
    enabledPlatformMcpConnections: EnabledPlatformMcpConnectionsSchema,
    projectId: z.string().optional(),
    organizationId: z.string().nullable().optional(),
    toolPromptId: z.string().optional(),
    researchMode: ResearchModeParamsSchema.optional(),
    fallbackModel: z.string().optional(),
    embeddingModel: z.string().optional(),
    queryComplexity: z.string(),
    imageConfig: GenerateImageToolCallSchema.optional(),
    audioConfig: AudioGenerationToolCallSchema.optional(),
    deepResearchConfig: z
      .object({
        maxDepth: z.number().int().min(1).max(DEEP_RESEARCH_MAX_DEPTH).optional(),
        duration: z.number().positive().max(DEEP_RESEARCH_MAX_DURATION_MIN).optional(),
        // searchers are passed via ToolContext, not through this API schema
        searchers: z.array(z.unknown()).optional(),
      })
      .optional(),
    extraContextMessages: z
      .array(
        z.object({
          role: z.enum(['user', 'assistant', 'system', 'function', 'tool']),
          content: z.union([z.string(), z.array(z.custom<MessageContentObject>())]),
          fabFileIds: z.array(z.string()).optional(),
          /** See the same field on the public request schema: send in the current user turn. */
          perTurn: z.boolean().optional(),
        })
      )
      .optional(),
    /** User's timezone (IANA format, e.g., "America/New_York") */
    timezone: z.string().optional(),
    /** Persona-based sub-agent filter - only these agent names are available for delegation */
    allowedAgents: z.array(z.string()).optional(),
    /** When true, Quest Processor injects Slack-specific tool configs (help, notebooks, curated files) */
    enableSlackTools: z.boolean().optional(),
    /**
     * Disclose the system prompt text this completion was assembled from. Exposed on the process
     * instance for the direct response of the request that asked for it, and never persisted -
     * the derived breakdown (`promptMeta.context.systemPromptDetails`) is the persisted half.
     */
    includeSystemPrompt: z.boolean().optional(),
    /**
     * Invoke already published the notebook's AutoName event at turn start, so the after-reply
     * AutoNameSessionFeature is skipped. Server-set by ChatCompletionInvoke, never from a client body.
     */
    autoNameDispatched: z.boolean().optional(),
  })
  .transform((b): typeof b & { authOrigin: AuthOrigin } => ({
    ...b,
    authOrigin: b.authOrigin ?? (b.apiKeyId ? 'apiKey' : 'internal'),
  }));

/** Private file inputs require affirmative admission on every known API-key turn. */
export function admitsPrivateFileInputs(turn: {
  authOrigin?: AuthOrigin;
  apiKeyId?: string;
  fileInputsAllowed?: boolean;
}): boolean {
  return turn.authOrigin === 'apiKey' || turn.apiKeyId !== undefined ? turn.fileInputsAllowed === true : true;
}
