import { z } from 'zod';

/**
 * Official B4M LLM tools.
 */
// Identifier-shaped, not the built-in enum: overlay-contributed tool names live outside it.
export const ToolNameSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, 'Invalid tool name');

export const b4mLLMTools = z.enum([
  'dice_roll',
  'image_generation',
  'edit_image',
  // Background-music generation (ElevenLabs); mirrors image_generation
  'music_generation',
  // Model-callable TTS + sound effects (OpenAI / ElevenLabs); mirrors image_generation
  'audio_generation',
  // Non-blocking video job creation; the job engine bills and renders
  'video_generation',
  // Studio Productions director tools; offered only with a production config (EnableStudioProductions)
  'production_storyboard',
  'production_generate_shot',
  'production_add_audio',
  'production_assemble',
  'weather_info',
  'web_search',
  'web_fetch',
  'wolfram_alpha',
  'math_evaluate',
  'mermaid_chart',
  'current_datetime',
  'current_model_details',
  'deep_research',
  'prompt_enhancement',
  'recharts',
  'edit_file',
  'blog_publish',
  'blog_edit',
  'blog_draft',
  // Time Machine & Night Sky tools
  'wikipedia_on_this_day',
  'moon_phase',
  'sunrise_sunset',
  'iss_tracker',
  'planet_visibility',
  // Knowledge base search
  'search_knowledge_base',
  // Chess engine
  'chess_engine',
  'retrieve_knowledge_content',
  // Cardinality - the one knowledge-base question ranked retrieval cannot answer
  'count_knowledge_base',
  // Corpus shape - topics, folders, pipeline health (#1292), alongside the cardinality tool above
  'describe_knowledge_base',
  // Typed decision checks (predicate/choice/score) - the same normalized answers and billing as
  // POST /api/v1/decisions, without spending a full generation turn
  'decide',
  // Slack read tools on the user's own Slack user token, offered while their Slack link is connected
  // (SLACK_ASSISTANT_READ_TOOL_NAMES in ../slack/assistantTools.ts)
  'search_messages',
  'read_message',
  'read_thread',
  'find_user',
  // Saving assistant-generated content into a data lake the caller can write to
  'list_my_data_lakes',
  'create_data_lake',
  'save_content_to_data_lake',
  // Read the caller's artifacts through the artifact viewer's own read rule (ARTIFACT_READ_TOOL_NAMES)
  'list_artifacts',
  'get_artifact',
  // Agent delegation
  'delegate_to_agent',
  // Navigation tool
  'navigate_view',
  // Jupyter notebook generation
  'generate_jupyter_notebook',
  // Excel generation
  'excel_generation',
  // Financial data
  'fmp_financial_data',
  // Bob synthetic-persona panel (premium overlay tool)
  'bob_panel_read',
  // User-defined skills - LLM-invocable instruction templates
  'skill',
]);
export type B4MLLMTools = z.infer<typeof b4mLLMTools>;

/**
 * The data-lake tools that write (make a lake, persist a file into one). A route withholds these
 * from an API key without datalake:write (dataLakeToolsDeniedFor in the client's
 * dataLakeScopes.ts).
 */
export const DATA_LAKE_WRITE_TOOL_NAMES = [
  'create_data_lake',
  'save_content_to_data_lake',
] as const satisfies readonly B4MLLMTools[];

/** The data-lake tools that only read; withheld from an API key without datalake:read the same way. */
export const DATA_LAKE_READ_TOOL_NAMES = ['list_my_data_lakes'] as const satisfies readonly B4MLLMTools[];

/**
 * The tools that read or reuse the content of the caller's files. A key without files:read is not
 * offered these (fileToolsDeniedFor in server-utils files/fileScopes.ts).
 */
export const FILE_READ_TOOL_NAMES = [
  'search_knowledge_base',
  'retrieve_knowledge_content',
  'count_knowledge_base',
  'describe_knowledge_base',
  'edit_file',
  'edit_image',
] as const satisfies readonly B4MLLMTools[];

/**
 * Tools a chat turn made with an MCP key (hosted or stdio) is never offered, even with tools enabled: they reach the
 * open web, publish, or delegate to agents. server/chatCompletion/turns/chatTurnRoute.ts denies them; user MCP
 * servers and connectors are withheld there too, through disableUserIntegrations.
 */
export const HOSTED_MCP_DENIED_TOOL_NAMES = [
  'web_search',
  'web_fetch',
  'deep_research',
  'blog_publish',
  'blog_edit',
  'blog_draft',
  'delegate_to_agent',
] as const satisfies readonly B4MLLMTools[];

/**
 * Chat tools that render media and spend generation credits. server/chatCompletion/turns/chatTurnRoute.ts denies
 * them on a turn made with an MCP key that lacks ai:generate, so a chat-only key cannot generate through send_message.
 */
export const MEDIA_GENERATION_TOOL_NAMES = [
  'image_generation',
  'edit_image',
  'music_generation',
  'audio_generation',
  'video_generation',
  'production_storyboard',
  'production_generate_shot',
  'production_add_audio',
  'production_assemble',
] as const satisfies readonly B4MLLMTools[];

/**
 * The artifact read tools. Same names and inputs as the MCP server's notebooks toolset, so web chat,
 * the CLI/MCP and Desktop agree. Offered on a signed-in chat turn that asks about artifacts
 * (shouldOfferArtifactTools in services).
 */
export const ARTIFACT_READ_TOOL_NAMES = ['list_artifacts', 'get_artifact'] as const satisfies readonly B4MLLMTools[];

/** Every data-lake tool - offered, trimmed and paired together (see resolveEnabledTools in services). */
export const DATA_LAKE_TOOL_NAMES = [
  ...DATA_LAKE_READ_TOOL_NAMES,
  ...DATA_LAKE_WRITE_TOOL_NAMES,
] as const satisfies readonly B4MLLMTools[];

/**
 * Pair the save tool with its companions: it cannot name a target lake without the list, or make
 * one without the create. Returns a new array and never adds a companion twice. Callers subtract
 * their denylist before AND after this, so a denied save pairs nothing in and a denied companion
 * stays denied. Shared by chat (resolveEnabledTools in services) and the agent paths
 * (pickEffectiveEnabledTools in apps/client, applyAgentToolPolicy in agents).
 *
 * `allowlist`: an explicit whitelist the companions may not exceed. `withCreate: false` for a host
 * with no approval gate, where an unrequested create would run unapproved (or kill a headless run).
 */
export function pairDataLakeTools<T extends string>(
  tools: readonly T[],
  options: { allowlist?: readonly string[]; withCreate?: boolean } = {}
): T[] {
  const out = [...tools];
  if (!out.includes('save_content_to_data_lake' as T)) return out;
  for (const name of DATA_LAKE_TOOL_NAMES) {
    if (out.includes(name as T)) continue;
    if (options.allowlist && !options.allowlist.includes(name)) continue;
    if (options.withCreate === false && name === 'create_data_lake') continue;
    out.push(name as T);
  }
  return out;
}

export const B4MLLMToolsList = b4mLLMTools.options.map(tool => tool);

/** Keep only recognized tool ids, dropping unknowns. Used by handlers to sanitize
 *  a caller-supplied `tools` list (validation keeps it a plain string[] so the
 *  wire schema stays OpenAPI-representable; the domain filter lives here). */
export function filterKnownTools(tools: readonly string[] | undefined): B4MLLMTools[] {
  return (tools ?? []).filter((t): t is B4MLLMTools => B4MLLMToolsList.includes(t as B4MLLMTools));
}

/**
 * Tool names implemented by premium overlay packages rather than by the core
 * tool registry. Implementations reach the chat pipeline at runtime via the
 * `externalTools` merge (premium glue codegen); core ships no implementation.
 * Names an overlay contributes that are not in b4mLLMTools resolve by name from
 * the generated map and need no entry here.
 */
export type PremiumOverlayToolName = Extract<B4MLLMTools, 'bob_panel_read'>;

/**
 * Recharts chart types.
 */

export const RechartsChartTypeSchema = z.enum([
  'LineChart',
  'AreaChart',
  'BarChart',
  'PieChart',
  'ScatterChart',
  'RadialBarChart',
  'ComposedChart',
  'Treemap',
  'FunnelChart',
  'RadarChart',
]);
export type RechartsChartType = z.infer<typeof RechartsChartTypeSchema>;

export const RechartsChartTypeList = RechartsChartTypeSchema.enum;

/** A Research Mode configuration's generation settings, also stored on each result it produced. */
export const ResearchModeParametersSchema = z.object({
  temperature: z.number().optional(),
  maxTokens: z.number().optional(),
  topP: z.number().optional(),
  presencePenalty: z.number().optional(),
  frequencyPenalty: z.number().optional(),
});

export type ResearchModeParameters = z.infer<typeof ResearchModeParametersSchema>;

/**
 * Schema for LLM model fallback information
 */
export const FallbackInfoSchema = z.object({
  sessionId: z.string(),
  primaryModel: z.string(),
  primaryModelName: z.string(),
  fallbackModel: z.string(),
  fallbackModelName: z.string(),
  /**
   * Backend of each side, so the badge can name the provider path without
   * inferring it from the id - a bare `deepseek-*` slug is the direct API on a
   * hosted deployment and an Ollama pull on a self-hosted one. Optional and
   * loosely typed: these payloads are persisted in browser storage, so a record
   * written by an older build has neither field and an unknown backend name from
   * a newer one must not fail the parse.
   */
  primaryModelBackend: z.string().optional(),
  fallbackModelBackend: z.string().optional(),
  /** The error that forced the first hop, PII-scrubbed and length-capped by sanitizeTelemetryError. */
  reason: z.string().optional(),
  timestamp: z.number(),
});

export type FallbackInfo = z.infer<typeof FallbackInfoSchema>;
