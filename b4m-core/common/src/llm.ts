import { z } from 'zod';
import { SESSION_RETENTION_MODES } from './sessionRetention';
import { DEEP_RESEARCH_MAX_DEPTH, DEEP_RESEARCH_MAX_DURATION_MIN } from './constants/llmLimits';
import { ChatCompletionCreateInputSchema, ImageOutputFormatSchema, OpenAIImageGenerationInput } from './schemas/openai';
import { b4mLLMTools, B4MLLMTools, ResearchModeParametersSchema } from './schemas/llm';
import { supportedVoiceGenerationVendor, voiceOutputFormatSchema } from './voiceGeneration';
import { BFLSafetyToleranceSchema } from './schemas/bfl';
import { PROMPT_TEXT_MAX } from './schemas/briefcasePrompt';
import { MAX_REFERENCE_IMAGES } from './utils/modelHelpers';
import { GenerationCallbackUrlSchema } from './schemas/generationCallback';
import { BillingOrganizationIdSchema } from './schemas/billingOrganization';
import { CompletionRunAttributionSchema } from './schemas/cliCompletions';
import { ChatToolModeSchema } from './schemas/promptMeta';

// Re-export LLM tools for external use
export { b4mLLMTools };
export type { B4MLLMTools };

export const DashboardParamsSchema = z.object({
  dashboardDataSources: z.array(
    z.object({
      sourceName: z.string(),
      data: z.unknown(),
    })
  ),
  promptName: z.string().optional(),
});

export const ResearchModeConfigurationSchema = z.object({
  id: z.string(),
  enabled: z.boolean(),
  model: z.string(),
  parameters: ResearchModeParametersSchema,
  label: z.string().optional(),
});

export const ResearchModeParamsSchema = z.object({
  enabled: z.boolean(),
  configurations: z.array(ResearchModeConfigurationSchema).max(4),
});

/**
 * Classifies a user's image-generation prompt as either a fresh request
 * or a continuation of the most recent generated image (refine/vary/edit).
 * Used to gate whether the prior session image is fed back as input.
 */
export const PromptIntentSchema = z.enum(['fresh', 'continuation']);
export type PromptIntent = z.infer<typeof PromptIntentSchema>;

/**
 * How the image route treats the caller's prompt. `auto` runs the session-history resolver
 * (pages/api/v1/image-generations.ts); `literal` sends it unchanged apart from truncation to the model's prompt limit.
 */
export const ImagePromptResolutionSchema = z.enum(['auto', 'literal']);
export type ImagePromptResolution = z.infer<typeof ImagePromptResolutionSchema>;

export const GenerateImageIvokeParamsSchema = OpenAIImageGenerationInput.extend({
  sessionId: z.string(),
  questId: z.string().optional(),
  organizationId: z.string().nullable().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  aspect_ratio: z.string().optional(),
  fabFileIds: z.array(z.string()).prefault([]),
  /**
   * Extra reference images, as access- and moderation-checked fabFile ids. GPT-image accepts
   * up to 15 alongside its primary image; FLUX.2 accepts up to 8 total inputs (4 for Klein) and
   * FLUX 3 up to 10, including all images attached through fabFileIds. Repeated reference ids collapse to one input.
   * FLUX.2 and FLUX 3 also collapse images with identical content.
   * FLUX 3 names the inputs ref_image_1..N in order: fabFileIds first, then these as listed.
   * Other models reject these on public endpoints and drop them in the service backstop.
   */
  referenceImageFabFileIds: z.array(z.string()).max(MAX_REFERENCE_IMAGES).optional(),
  tools: z.array(z.union([b4mLLMTools, z.string()])).optional(),
  safety_tolerance: BFLSafetyToleranceSchema,
  // prefault rather than optional so the generated spec carries the default; BFL is the only
  // provider that acts on it (see supportsPromptUpsampling).
  prompt_upsampling: z
    .boolean()
    .prefault(false)
    .describe(
      'Let the provider rewrite and expand the prompt before rendering. Applies to Black Forest ' +
        'Labs (FLUX) models only; other models ignore it. Defaults to false.'
    ),
  seed: z.number().nullable().optional(),
  output_format: ImageOutputFormatSchema.nullable().optional(),
  /** Resolved by the API route's prompt resolver. Defaults to 'fresh' for first-turn or sessions with no prior image. */
  intent: PromptIntentSchema.optional(),
  promptEnhancement: z
    .object({
      originalPrompt: z.string(),
      enhancedPrompt: z.string(),
      promptWasEnhanced: z.boolean(),
      /** Resolver intent - drives the banner's framing (continuation = "context applied" vs fresh = "enhanced"). */
      intent: PromptIntentSchema.optional(),
    })
    .optional(),
});
export type GenerateImageIvokeParams = z.infer<typeof GenerateImageIvokeParamsSchema>;

/**
 * snake_case alias of `organizationId` on the public image request bodies. The route maps it
 * (`resolveBillingOrgInput`) rather than the schema, which a public request schema may not
 * `.transform()`. Same rules as `organizationId`: null bills personal, blank is a 422.
 */
/** A FLUX 3 edit region, using normalized [y_min, x_min, y_max, x_max] coordinates. */
const bflCoordinate = (axis: string) =>
  z.number().min(0, `${axis} must be in [0, 1]`).max(1, `${axis} must be in [0, 1]`);

export const BflEditRegionSchema = z.object({
  prompt: z.string().min(1),
  bbox: z
    .tuple([bflCoordinate('y_min'), bflCoordinate('x_min'), bflCoordinate('y_max'), bflCoordinate('x_max')])
    .superRefine(([yMin, xMin, yMax, xMax], context) => {
      if (yMin >= yMax) context.addIssue({ code: 'custom', message: 'y_min must be less than y_max' });
      else if (Math.round(yMin * 1000) >= Math.round(yMax * 1000))
        context.addIssue({ code: 'custom', message: 'y_min and y_max must span at least one unit on the 0-1000 grid' });
      if (xMin >= xMax) context.addIssue({ code: 'custom', message: 'x_min must be less than x_max' });
      else if (Math.round(xMin * 1000) >= Math.round(xMax * 1000))
        context.addIssue({ code: 'custom', message: 'x_min and x_max must span at least one unit on the 0-1000 grid' });
    }),
});
export type BflEditRegion = z.infer<typeof BflEditRegionSchema>;
export const MAX_BFL_EDIT_REGIONS = 8;
export const BflEditRegionsSchema = z
  .array(BflEditRegionSchema)
  .max(MAX_BFL_EDIT_REGIONS, `At most ${MAX_BFL_EDIT_REGIONS} edit_regions are allowed`);

export function validateBflEditRegions(regions: BflEditRegion[]): string[] {
  const parsed = BflEditRegionsSchema.safeParse(regions);
  if (parsed.success) return [];
  return parsed.error.issues.map(issue => {
    const [index, ...path] = issue.path;
    const prefix = typeof index === 'number' ? `edit_regions[${index}]` : 'edit_regions';
    const field = path.filter(part => typeof part === 'string').join('.');
    return `${prefix}${field ? `.${field}` : ''}: ${issue.message}`;
  });
}

/**
 * FLUX 3's edit-with-boxes example uses prompt-inline entries with `from`, `src_bbox`, and
 * `tgt_bbox`, rather than the `bbox` entries used for text-to-image layouts. Replacement regions
 * have no copied source pixels; the source image is the first entry in `images` (`ref_image_0`).
 * Coordinates use the documented 0-1000 integer grid, vertical axis first.
 * https://docs.bfl.ai/api-reference/utility/generate-an-image-with-flux-3-klein
 */
export function formatBflEditRegionsPrompt(prompt: string, regions: BflEditRegion[]): string {
  const validated = BflEditRegionsSchema.parse(regions);
  if (validated.length === 0) return prompt;
  const layout = validated.map((region, index) => ({
    id: `region_${index}`,
    from: null,
    src_bbox: null,
    tgt_bbox: region.bbox.map(coordinate => Math.round(coordinate * 1000)),
    desc: region.prompt,
  }));
  const references = validated.map((_, index) => `<region_${index}>`).join(' ');
  return `In <ref_image_0>, ${prompt} Edit ${references}. Keep everything outside the edited regions unchanged.\n\n${JSON.stringify(layout)}`;
}

const BillingOrgIdAliasSchema = BillingOrganizationIdSchema.describe(
  'Alias of `organizationId`, for callers used to the snake_case video and music bodies. Sending both ' +
    'with different values is a 422.'
);

// `intent` and `promptEnhancement` are outputs of the route's prompt resolver, which always sets
// them, so they are not part of the public request (api-contract/contracts/imageGeneration.contract.ts).
export const GenerateImageRequestBodySchema = GenerateImageIvokeParamsSchema.omit({
  intent: true,
  promptEnhancement: true,
}).extend({
  sessionId: z.string().optional(),
  sessionName: z.string().optional(),
  organizationId: BillingOrganizationIdSchema,
  organization_id: BillingOrgIdAliasSchema,
  callbackUrl: GenerationCallbackUrlSchema.optional(),
  projectId: z.string().optional(),
  prompt_resolution: ImagePromptResolutionSchema.optional().describe(
    'How the prompt is treated before it reaches the image model. `"auto"` (the default) resolves it ' +
      'against the session history, so a follow-up such as "make it darker" is rewritten to carry the ' +
      'previous subject and the prior image is fed back as input. `"literal"` skips that step: the ' +
      "prompt is sent unchanged (apart from truncation to the model's prompt limit), `intent` is " +
      '`"fresh"`, `promptWasEnhanced` is `false`, and a prior session image is carried forward only ' +
      'for models that cannot run without an input image. Use `"literal"` when the prompt is already ' +
      'self-contained, for example when an agent or pipeline builds it.'
  ),
  run: CompletionRunAttributionSchema.optional().describe(
    "The completion run this call is made for. Its cost is claimed against that run's budget when the " +
      'render is held, and the call is refused with 422 `run_budget_exhausted` when it does not fit: ' +
      'synchronously when the run cannot cover even the cheapest form of the render, otherwise on the ' +
      'polled quest (`type: "error"`, `errorCode: "run_budget_exhausted"`). The run bills its own account.'
  ),
});
export type GenerateImageRequestBody = z.infer<typeof GenerateImageRequestBodySchema>;

export const GenerateImageToolCallSchema = OpenAIImageGenerationInput.extend({
  safety_tolerance: z.number().optional(),
  prompt_upsampling: z.boolean().optional(),
  output_format: ImageOutputFormatSchema.nullable().optional(),
  seed: z.number().nullable().optional(),
  editModel: z.string().optional(), // Model to use for image editing operations (separate from generation model)
}).omit({
  prompt: true,
});
export type GenerateImageToolCall = z.infer<typeof GenerateImageToolCallSchema>;

/**
 * Current audio-generation selections threaded into chat dispatch so the
 * `audio_generation` tool has defaults without the model having to pick a
 * provider/voice. Mirrors how `imageConfig` (GenerateImageToolCall) threads the
 * image selections. Assembled client-side from the `useAudioGenSettings` store
 * (the single source of truth - see #1055/PR #1183); every field is optional so
 * the tool falls back to its own defaults when a caller sends nothing.
 */
export const AudioGenerationToolCallSchema = z.object({
  /** TTS provider for speech. Defaults to openai when unset. */
  ttsProvider: supportedVoiceGenerationVendor.optional(),
  /** Provider voice id/name; empty/unset falls back to the provider default. */
  voice: z.string().optional(),
  /** Output container for speech. Defaults to mp3. */
  format: voiceOutputFormatSchema.optional(),
  /** ISO 639-1 language pin for ElevenLabs speech; unset lets the provider auto-detect. */
  languageCode: z.string().optional(),
  /**
   * Sound-effect clip length in seconds; null/unset lets the provider auto-select.
   * Bounded to the same 0.5-30 range the direct sound-effects endpoint enforces
   * (`soundGeneration.ts`) so a crafted client can't ship a huge duration that
   * scales the per-second credit charge linearly.
   */
  durationSeconds: z.number().min(0.5).max(30).nullable().optional(),
  /** Sound-effect prompt adherence (0-1), matching the direct endpoint's bound. */
  promptInfluence: z.number().min(0).max(1).optional(),
});
export type AudioGenerationToolCall = z.infer<typeof AudioGenerationToolCallSchema>;

export const EditImageRequestBodySchema = OpenAIImageGenerationInput.extend({
  sessionId: z.string(),
  questId: z.string().optional(),
  organizationId: BillingOrganizationIdSchema,
  organization_id: BillingOrgIdAliasSchema,
  aspect_ratio: z.string().optional(),
  fabFileIds: z.array(z.string()).prefault([]),
  /**
   * Extra gpt-image or FLUX.2 reference images, as fabFile ids. On this endpoint `fabFileIds`
   * is the inpainting mask (FLUX.2 takes none), not an image input, so references need their
   * own field: they are appended after `image` (the edit source). OpenAI applies the mask to
   * the first entry of that array, i.e. always to `image`, never to a reference. fabFile ids
   * rather than URLs so the existing access + moderation gates (findAccessibleInIds,
   * isImageServeable) still apply. gpt-image and FLUX.2 only: the public endpoint rejects
   * them for Fill and Gemini (assertReferenceImagesSupported); FLUX.2's limit is in
   * getMaxEditReferenceImages. Repeated ids collapse to one anchor. On gpt-image each unique
   * one is billed as an input image (see MAX_REFERENCE_IMAGES); FLUX.2 bills a flat
   * per-image price.
   */
  referenceImageFabFileIds: z.array(z.string()).max(MAX_REFERENCE_IMAGES).optional(),
  image: z.string(),
  // OpenAIImageGenerationInput doesn't declare this; without it here, ImageEdit.ts's
  // `...rest` spread silently strips any client-sent output_format before it ever reaches
  // ImageEditBodySchema's own (narrower) field.
  output_format: ImageOutputFormatSchema.nullable().optional(),
  // Same `...rest` strip as output_format. Supporting BFL models honour it; FLUX 3 Image, gpt-image and Gemini ignore it.
  seed: z.number().nullable().optional(),
  /**
   * BFL region-edit bounding boxes. Each entry carries a per-region prompt and a
   * \`[y_min, x_min, y_max, x_max]\` box in normalised [0, 1] coordinates (BFL convention).
   * Accepted on BFL FLUX 3 models only (others → 400). Schema-validated on ingress (422 on
   * bad coordinates / degenerate boxes / over-cap count), then converted to BFL's prompt-inline
   * JSON layout format (0-1000 integer grid) by {@link formatBflEditRegionsPrompt} before the
   * request reaches the provider.
   */
  edit_regions: BflEditRegionsSchema.optional(),
  callbackUrl: GenerationCallbackUrlSchema.optional(),
  run: CompletionRunAttributionSchema.optional().describe(
    "The completion run this call is made for. Its cost is claimed against that run's budget when the " +
      'edit is held, and the call is refused with 422 `run_budget_exhausted` when it does not fit: ' +
      'synchronously when the run cannot cover even the cheapest form of the edit, otherwise on the ' +
      'polled quest (`type: "error"`, `errorCode: "run_budget_exhausted"`). The run bills its own account.'
  ),
});

/**
 * Wire value for "no history window". It is the top mark on the client's history slider
 * (apps/client/app/components/FibonacciSlider.tsx), so it is a slider position rather than a
 * count, and clients keep sending it. The server translates it to UNLIMITED_HISTORY_COUNT once,
 * on ingress; after that only promptMeta.requestedHistoryCount, which records the raw request,
 * still holds this value.
 */
export const CLIENT_UNLIMITED_HISTORY_VALUE = 14;

/**
 * Internal marker for "no history window". Deliberately negative so it sits outside the
 * [MIN_HISTORY_COUNT, MAX_HISTORY_COUNT] range that ChatCompletionProcess clamps computed history
 * counts into: a computed count can never collide with it the way the old in-range sentinel did.
 * Not a count - anything doing arithmetic on it must go through resolveHistoryFetchLimit.
 */
export const UNLIMITED_HISTORY_COUNT = -1;

/** Quests fetched per history page when the caller sets no window of its own. */
export const DEFAULT_HISTORY_FETCH_LIMIT = 14;

export const isUnlimitedHistory = (historyCount: number | null | undefined): boolean =>
  historyCount === UNLIMITED_HISTORY_COUNT;

/**
 * A usable number for callers that need one (page size, overflow math, telemetry). Unlimited
 * history has no count, so it resolves to the default page size, which is what an unwindowed
 * request has always actually fetched.
 */
export const resolveHistoryFetchLimit = (historyCount: number | null | undefined): number =>
  isUnlimitedHistory(historyCount) || historyCount == null ? DEFAULT_HISTORY_FETCH_LIMIT : historyCount;

/** Server ingress: swap the client's slider sentinel for the internal marker, exactly once. */
export const normalizeRequestedHistoryCount = (historyCount: number): number =>
  historyCount === CLIENT_UNLIMITED_HISTORY_VALUE ? UNLIMITED_HISTORY_COUNT : historyCount;

/**
 * Most platform connector ids one request may carry; a bound on what reaches a Mongo `$in`. Generous
 * because the composer keeps an id across an admin's disable and re-enable and never prunes it.
 */
export const MAX_ENABLED_PLATFORM_MCP_CONNECTIONS = 200;

/** Platform MCP connector ids (ObjectId hex) the composer switched on. */
export const EnabledPlatformMcpConnectionsSchema = z
  .array(z.string().regex(/^[a-f\d]{24}$/i))
  .max(MAX_ENABLED_PLATFORM_MCP_CONNECTIONS)
  .optional();

// Not strict: an older client can still send the retired QuestMaster fields (enableQuestMaster,
// questMaster). They are stripped on parse and ignored.
export const ChatCompletionInvokeParamsSchema = z.object({
  /** Notebook session ID */
  sessionId: z.string(),
  /**
   * A wire value, so never UNLIMITED_HISTORY_COUNT: normalization happens later, in
   * ChatCompletionProcess, and the marker lives only inside that call. Rejecting negatives
   * here makes that invariant enforceable rather than merely conventional, so a future path
   * that forwards a raw client number cannot smuggle the internal marker in from outside.
   * Zero is legitimate (image models ask for no history).
   */
  historyCount: z.number().nonnegative(),
  /** Epoch ms when the client submitted the prompt (for the request-lifecycle status log). */
  clientSubmittedAt: z.number().optional(),
  imageConfig: GenerateImageToolCallSchema.optional(),
  audioConfig: AudioGenerationToolCallSchema.optional(),
  deepResearchConfig: z
    .object({
      maxDepth: z.number().int().min(1).max(DEEP_RESEARCH_MAX_DEPTH).optional(),
      duration: z.number().positive().max(DEEP_RESEARCH_MAX_DURATION_MIN).optional(),
      // Note: searchers are passed via ToolContext and not through this API schema
      searchers: z.array(z.any()).optional(),
    })
    .optional(),
  fabFileIds: z.array(z.string()),
  /** Prompt message */
  message: z.string(),
  messageFileIds: z.array(z.string()).prefault([]),
  questId: z.string().optional(),
  /**
   * Correct-and-retry: the quest whose answer the user says was wrong. Produces a NEW quest
   * carrying the user's correction, rather than overwriting the flagged one the way `questId`
   * (retry) does - the original answer has to survive for the evaluation-pair export to read it.
   * Validated server-side against the resolved session before it is persisted.
   */
  correctsQuestId: z.string().optional(),
  /** Extra context messages to include in the conversation from external sources */
  extraContextMessages: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant', 'system', 'function', 'tool']),
        content: z.union([z.string(), z.array(z.any())]),
        fabFileIds: z.array(z.string()).optional(),
        /**
         * Send this message in the current user turn instead of the system prompt, keeping the
         * system prefix byte-stable for prompt caching. Only for content that changes every turn
         * (a view description, a per-send brief); a caller's actual system prompt must not set it.
         */
        perTurn: z.boolean().optional(),
      })
    )
    .optional(),
  /** Dashboard related params */
  dashboardParams: DashboardParamsSchema.optional(),
  /** LLM params */
  params: ChatCompletionCreateInputSchema,
  /**
   * How much of the system stack to put in front of the model, for callers that need a completion
   * they can compare against the bare provider model. Unset keeps the full stack - what every
   * in-app completion wants. See PROMPT_MODE_SOURCES in services/llm/systemPromptSources.
   */
  promptMode: z.enum(['raw', 'grounded', 'surface']).optional(),
  /**
   * Suppress OUR server-side auto-offers without entering a promptMode. Exists because promptMode
   * was the only switch for the offer and it also strips every authored prompt, so no caller could
   * have an arm that went unoffered AND kept the abstention licence.
   *
   * Gates the auto-add sites (the knowledge offer in resolveEnabledTools, the navigate_view
   * auto-add, the blog/skill gate), unioned with `Boolean(promptMode)` by
   * resolveSkipAutoOffers. A force-on, not an override: `false` under a promptMode still suppresses.
   * Withholding navigate_view also drops the viewRegistry system block, which only describes it.
   *
   * `buildSharedTools`' `offerOnlyNamedTools` (see sharedToolBuilder.ts) reads the same union for
   * the same reason: MCP tools merged past the `enabledTools` filter are withheld too, since the
   * caller never named them either. Unlike the auto-add sites, this one can still be reached per
   * tool - a caller with `session.enabledTools` (not the public `tools` field, which
   * `filterKnownTools` strips non-native ids from before this flag is even consulted) can name one
   * MCP tool by its namespaced `server__tool` id and keep it while every unnamed sibling is
   * withheld.
   *
   * Withholds the OFFER, not knowledge: `session.forceKnowledgeRetrieval` is untouched, and an
   * already-attached corpus is inlined rather than deferred to the tool. An arm that must see no
   * knowledge at all also needs a session with no attachments and forced retrieval off.
   */
  skipAutoOffers: z.boolean().optional(),
  /**
   * Per-request twin of `session.disableUserIntegrations`, ORed with it: no user MCP servers, no
   * agents or agent delegation, and no user skills (catalog or `/skill` expansion). For a server
   * caller running a prompt the user did not author (e.g. a Slack workflow step), where the user's
   * own integrations must not be reachable from that prompt.
   */
  disableUserIntegrations: z.boolean().optional(),
  /**
   * Withhold only the reply-choices guidance, for a caller with no button UI (voice speaks the
   * raw reply stream, so a choices block would be read aloud). Narrower than `skipAutoOffers`,
   * which also withholds knowledge and MCP offers such a caller may still need.
   */
  skipReplyChoices: z.boolean().optional(),
  /**
   * Tools to withhold on this turn, unioned with `session.disabledTools` and applied at every
   * denylist site including the final pass after buildTools. A client may send it, but it can only add:
   * a route merges its own server-derived denials (dataLakeToolsDeniedFor) over any
   * client value, so a caller can only ADD denials, never lift one.
   */
  deniedTools: z.array(z.string()).optional(),
  /**
   * Caller-supplied system-prompt text. Rendered as a defended, deference-postured block
   * appended last in the system-prompt stack. Reached by both POST /api/chat and /api/v1/turns.
   *
   * This cap is the universal backstop, not a duplicate of a route check: the parse that opens
   * invoke() runs outside any try and before a quest row is written, so it holds for every caller
   * including ones that pass through no route schema. Do not drop it on the assumption that
   * whoever called validated first.
   */
  systemPrompt: z.string().max(PROMPT_TEXT_MAX).optional(),
  /** Whether Mementos is enabled */
  enableMementos: z.boolean().optional(),
  /** Whether Artifacts is enabled */
  enableArtifacts: z.boolean().optional(),
  /** Whether Agents is enabled */
  enableAgents: z.boolean().optional(),
  /** Whether Lattice (financial pro-forma modeling) is enabled */
  enableLattice: z.boolean().optional(),
  /** LLM tools to enable (built-in tools or MCP tool names) */
  tools: z.array(z.union([b4mLLMTools, z.string()])).optional(),
  /** Enabled MCP servers */
  mcpServers: z.array(z.string()).optional(),
  /**
   * Slugs of custom MCP connectors switched off in the composer; every other enabled connector is
   * offered. An opt-out list, not part of `mcpServers`: the client fills that list with built-in
   * server names before any custom connector exists, so reading it as an allowlist for connectors
   * would switch them all off.
   */
  disabledMcpConnections: z.array(z.string()).optional(),
  /**
   * Ids of the platform connectors the user switched on in the composer. Opt-in, unlike
   * `disabledMcpConnections`: a platform connector is offered to no one who has not switched it on,
   * so a request without this list gets none.
   */
  enabledPlatformMcpConnections: EnabledPlatformMcpConnectionsSchema,
  /** Project ID */
  projectId: z.string().optional(),
  /** Organization ID */
  organizationId: z.string().nullable().optional(),
  /** Tool prompt ID to use for the LLM */
  toolPromptId: z.string().optional(),
  /** Research Mode related params */
  researchMode: ResearchModeParamsSchema.optional(),
  /** Fallback model ID to try if primary model fails */
  fallbackModel: z.string().optional(),
  /** Embedding model to use */
  embeddingModel: z.string().optional(),
  /** User's timezone (IANA format, e.g., "America/New_York") */
  timezone: z.string().optional(),
  /** Persona-based sub-agent filter - only these agent names are available for delegation */
  allowedAgents: z.array(z.string()).optional(),
  /** When true, Quest Processor injects Slack-specific tool configs (help, notebooks, curated files) */
  enableSlackTools: z.boolean().optional(),
  /** Public /api/chat `toolMode`, persisted on promptMeta for tool-calling evals. */
  toolMode: ChatToolModeSchema.optional(),
  /**
   * Agent-mode toggle state forwarded from the composer. The chat
   * completion path itself does not branch on this - that decision happens
   * upstream in `routeQuery()` on the client (and, post-M4, on the server).
   * Plumbed through so telemetry and future per-decision routing logs can
   * attribute the choice to its source (manual toggle vs. classifier vs.
   * mention) without re-deriving it.
   */
  agentMode: z
    .object({
      enabled: z.boolean(),
      source: z.enum(['toggle', 'classifier', 'mention', 'user-default', 'agent_literal', 'complexity']),
    })
    .optional(),
});
export type ChatCompletionInvokeParams = z.infer<typeof ChatCompletionInvokeParamsSchema>;

// toolMode is omitted so an in-app request cannot stamp a mode no tool selection ran under; only
// /api/chat sets it, after its own toolMode handling.
export const LLMApiRequestBodySchema = ChatCompletionInvokeParamsSchema.omit({ toolMode: true }).extend({
  /** Notebook session ID */
  sessionId: z.string().optional(),
  /** Notebook session name */
  sessionName: z.string().optional(),
  /**
   * Agents to stamp on a session this request creates (the composer's Agents panel on `/new`).
   * Session-creation input, not a completion parameter, so it is applied only when `sessionId`
   * is absent; ignored when an existing session is resolved.
   */
  agentIds: z.array(z.string()).optional(),
  /** `temporary` asks for a temporary chat; like `agentIds`, applied only when `sessionId` is absent. */
  retentionMode: z.enum(SESSION_RETENTION_MODES).optional(),
  /**
   * The subset of `messageFileIds` the user scoped to this message only. Every other notebook-scope
   * message attachment is pinned to the session so it stays in context on later turns.
   */
  messageOnlyFileIds: z.array(z.string()).optional(),
});
export type LLMApiRequestBody = z.infer<typeof LLMApiRequestBodySchema>;

// ============================================================================
// Prompt Caching Types (Provider-Agnostic)
// ============================================================================

import type { ModelBackend } from './models';

/**
 * Provider-agnostic cache strategy configuration
 * Works across all providers (Anthropic, OpenAI, Gemini, xAI, Bedrock)
 */
export interface ICacheStrategy {
  /** Master switch - enables caching for this request */
  enableCaching?: boolean;

  /** Cache system prompts/instructions */
  cacheSystemPrompt?: boolean;

  /** Cache tool definitions */
  cacheTools?: boolean;

  /** Cache conversation history */
  cacheConversationHistory?: boolean;

  /**
   * Number of trailing messages to exclude from the conversation-history cache
   * breakpoint. Lets a caller append volatile, per-request content (e.g. a
   * reminder message that's stripped and rebuilt every turn) after the stable
   * history without it becoming the (never-reusable) cache anchor. Defaults to
   * 0, i.e. the breakpoint anchors on the last message.
   */
  historyCacheExcludeTrailingCount?: number;

  /** Preferred TTL (only applicable to Anthropic, Bedrock) */
  cacheTTL?: '5m' | '1h';

  /** Optional conversation ID for xAI Grok cache affinity */
  conversationId?: string;

  /**
   * Stable id for one session (the B4M session id), sent hashed as SubQ's `prompt_cache_key` so
   * every turn of a session lands on the same cache. Ignored by every other backend.
   */
  promptCacheKey?: string;

  /**
   * Provider-specific overrides (advanced usage)
   * For most cases, leave undefined and use auto-detection
   */
  providerHints?: {
    anthropic?: AnthropicCacheConfig;
    openai?: OpenAICacheConfig;
    gemini?: GeminiCacheConfig;
    xai?: XAICacheConfig;
  };
}

/**
 * Anthropic-specific cache configuration
 */
export interface AnthropicCacheConfig {
  /** Explicit cache_control placement */
  breakpoints?: ('tools' | 'system' | 'history')[];
  ttl?: '5m' | '1h';
}

/**
 * OpenAI-specific cache configuration
 * OpenAI caching is automatic - no config needed
 */
export interface OpenAICacheConfig {
  // Placeholder for future options
}

/**
 * Gemini-specific cache configuration
 */
export interface GeminiCacheConfig {
  /** Use explicit caching API (vs implicit) */
  useExplicitCache?: boolean;
  /** For reusing existing cache */
  cacheId?: string;
}

/**
 * xAI-specific cache configuration
 */
export interface XAICacheConfig {
  /** Conversation ID for cache affinity */
  conversationId?: string;
}

/**
 * Unified cache usage statistics (normalized across providers)
 */
export interface CacheUsageStats {
  provider: ModelBackend;
  model: string;

  // Token counts
  totalInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  uncachedTokens: number;

  // Performance metrics
  cacheHitRate: number; // 0-100%
  costSavingsPercent: number; // 0-100%
  estimatedLatencyReduction: number; // 0-100%

  // Provider-specific metadata
  providerMetadata?: Record<string, unknown>;
}
