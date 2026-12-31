import { ToolDefinition } from './base/types';
export type { ToolContext, ToolDefinition } from './base/types';
export { mergeRetrievalSummary, type RetrievalSummary } from './retrievalSummaryMerge';
// For tools defined outside this package, so their nested llm.complete calls record usage the same way.
export { recordToolOperationalUsage, type RecordToolOperationalUsageArgs } from './base/recordToolOperationalUsage';
import { diceRollTool } from './implementation/diceroll';
import { weatherTool } from './implementation/weather';
import { imageGenerationTool } from './implementation/imageGeneration';
import { musicGenerationTool } from './implementation/musicGeneration';
import { audioGenerationTool } from './implementation/audioGeneration';
import { videoGenerationTool } from './implementation/videoGeneration';
import {
  productionAddAudioTool,
  productionAssembleTool,
  productionGenerateShotTool,
  productionStoryboardTool,
} from './implementation/production';
import { webSearchTool } from './implementation/websearch';
import { webFetchTool } from './implementation/webfetch';
import { wolframAlphaTool } from './implementation/wolfram_alpha';
import { mathTool } from './implementation/math';
import { mermaidChartTool } from './implementation/mermaidChart';
import { currentDateTimeTool } from './implementation/currentDateTime';
import { currentModelDetailsTool } from './implementation/currentModelDetails';
import { deepResearchTool } from './implementation/deepResearch';
import { B4MLLMTools, PremiumOverlayToolName } from '@bike4mind/common';
import { promptEnhancementTool } from './implementation/promptEnhancement';
import { rechartsTool } from './implementation/recharts';
import { editFileTool } from './implementation/editFile';
import { imageEditTool } from './implementation/imageEdit';
import { blogPublishTool } from './implementation/blogPublish';
import { blogEditTool } from './implementation/blogEdit';
import { blogDraftTool } from './implementation/blogDraft';
import { wikipediaOnThisDayTool } from './implementation/wikipediaOnThisDay';
import { moonPhaseTool } from './implementation/moonPhase';
import { sunriseSunsetTool } from './implementation/sunriseSunset';
import { issTrackerTool } from './implementation/issTracker';
import { planetVisibilityTool } from './implementation/planetVisibility';
import { knowledgeBaseSearchTool } from './implementation/knowledgeBaseSearch';
import { knowledgeBaseRetrieveTool } from './implementation/knowledgeBaseRetrieve';
import { knowledgeBaseCountTool } from './implementation/knowledgeBaseCount';
import { describeKnowledgeBaseTool } from './implementation/describeKnowledgeBase';
import { decideTool } from './implementation/decide';
import { slackAssistantTools } from './implementation/slackAssistant';
import { createDataLakeTool, listMyDataLakesTool, saveContentToDataLakeTool } from './implementation/dataLakeContent';
import { navigateViewTool } from './implementation/navigateView';
import { getArtifactTool, listArtifactsTool } from './implementation/artifacts';
import { jupyterNotebookTool } from './implementation/jupyterNotebook';
import { excelGenerationTool } from './implementation/excelGeneration';
import { fmpTool } from './implementation/fmp';
import { skillTool } from './implementation/skill';
import { chessEngineTool } from './implementation/chessEngine';
import { setShowUserQuestionFn } from './implementation/askUserQuestion';

export type LlmTools = B4MLLMTools;
export type CliLlmTools =
  | 'file_read'
  | 'create_file'
  | 'edit_local_file'
  | 'glob_files'
  | 'grep_search'
  | 'delete_file'
  | 'bash_execute'
  | 'check_shell_output'
  | 'write_shell_stdin'
  | 'list_background_shells'
  | 'kill_background_shell'
  | 'recent_changes'
  | 'lattice_create_model'
  | 'lattice_add_entity'
  | 'lattice_set_value'
  | 'lattice_create_rule'
  | 'lattice_query'
  | 'lattice_explain'
  | 'ask_user_question';
export type SlackLlmTools =
  | 'slackbot_help'
  | 'list_curated_files'
  | 'share_curated_file'
  | 'notebook_new'
  | 'notebook_status'
  | 'cancel_pending_action';
export { setShowUserQuestionFn };
export type {
  UserQuestionPayload,
  UserQuestionResponse,
  UserQuestion,
  QuestionOption,
  UserQuestionAnswer,
} from './implementation/askUserQuestion';

export { isVideoToolConfig, type VideoToolConfig } from './implementation/videoGeneration';
export { isMusicToolConfig, type MusicToolConfig } from './implementation/musicGeneration';
export {
  AUDIO_JOB_INLINE_TIMEOUT_MS,
  withAudioToolJobs,
  type AudioToolConfig,
  type AudioToolJobs,
} from './implementation/audioGeneration';
export {
  PRODUCTION_TOOL_NAMES,
  isProductionToolConfig,
  productionAddAudioTool,
  productionGenerateShotTool,
  type ProductionAudioAdapter,
  type ProductionAudioResult,
  type ProductionJobView,
  type ProductionToolConfig,
} from './implementation/production';
export {
  buildEditJobRequest,
  buildGenerateJobRequest,
  clampImageCount,
  isImageJobToolConfig,
  type ImageJobRequestDraft,
  type ImageLimitRefusal,
  type ImageToolConfig,
  type ImageToolJobsResult,
} from './implementation/imageGeneration';
export type { Searcher, SearchResult, ContentExtractionResult } from './implementation/deepResearch';

/**
 * Canonical list of Lattice tool names. Lattice (financial pro-forma modeling)
 * is gated behind the `enableLattice` feature flag; when enabled, callers append
 * these to their `enabledTools` so the LLM can offload structured data into a
 * queryable model instead of carrying it in the context window.
 *
 * Names only - no implementations - so this stays web-safe. `tools/index` is
 * imported broadly by the Next app; the resolvable implementations live in the
 * CLI-isolated `cliTools` module (`latticeToolDefinitions`) to avoid dragging
 * Turbopack into the tool implementations (see `cliTools.ts` header).
 */
export const LATTICE_TOOL_NAMES = [
  'lattice_create_model',
  'lattice_add_entity',
  'lattice_set_value',
  'lattice_create_rule',
  'lattice_query',
  'lattice_explain',
] as const satisfies readonly CliLlmTools[];

export const b4mTools = {
  dice_roll: diceRollTool,
  weather_info: weatherTool,
  image_generation: imageGenerationTool,
  edit_image: imageEditTool,
  music_generation: musicGenerationTool,
  audio_generation: audioGenerationTool,
  video_generation: videoGenerationTool,
  production_storyboard: productionStoryboardTool,
  production_generate_shot: productionGenerateShotTool,
  production_add_audio: productionAddAudioTool,
  production_assemble: productionAssembleTool,
  web_search: webSearchTool,
  web_fetch: webFetchTool,
  wolfram_alpha: wolframAlphaTool,
  math_evaluate: mathTool,
  mermaid_chart: mermaidChartTool,
  current_datetime: currentDateTimeTool,
  current_model_details: currentModelDetailsTool,
  deep_research: deepResearchTool,
  prompt_enhancement: promptEnhancementTool,
  recharts: rechartsTool,
  edit_file: editFileTool,
  blog_publish: blogPublishTool,
  blog_edit: blogEditTool,
  blog_draft: blogDraftTool,
  // Time Machine & Night Sky tools
  wikipedia_on_this_day: wikipediaOnThisDayTool,
  moon_phase: moonPhaseTool,
  sunrise_sunset: sunriseSunsetTool,
  iss_tracker: issTrackerTool,
  planet_visibility: planetVisibilityTool,

  // Knowledge base tools
  search_knowledge_base: knowledgeBaseSearchTool,
  // Chess engine
  chess_engine: chessEngineTool,
  retrieve_knowledge_content: knowledgeBaseRetrieveTool,
  count_knowledge_base: knowledgeBaseCountTool,
  describe_knowledge_base: describeKnowledgeBaseTool,
  decide: decideTool,
  ...slackAssistantTools,
  list_my_data_lakes: listMyDataLakesTool,
  create_data_lake: createDataLakeTool,
  save_content_to_data_lake: saveContentToDataLakeTool,

  // Artifact read tools (the viewer's own read rule)
  list_artifacts: listArtifactsTool,
  get_artifact: getArtifactTool,

  // Navigation tool
  navigate_view: navigateViewTool,

  // Jupyter notebook generation
  generate_jupyter_notebook: jupyterNotebookTool,

  // Excel generation
  excel_generation: excelGenerationTool,

  // Financial data
  fmp_financial_data: fmpTool,

  // User-defined skills (LLM-invokable instruction templates)
  skill: skillTool,
} satisfies {
  // PremiumOverlayToolName: implemented by premium overlay packages, supplied at
  // runtime via the externalTools merge - core intentionally has no entry for them.
  [
    key in Exclude<LlmTools, CliLlmTools | 'delegate_to_agent' | SlackLlmTools | PremiumOverlayToolName>
  ]: ToolDefinition;
};

/**
 * `generateTools` / `generateMcpTools` / `generateMcpToolsFromCache` live in the
 * implementation-free `toolGenerators` module so CLI-safe entry points can import
 * them without dragging the full tool graph (and its server-only deps: jimp,
 * @aws-sdk/client-rekognition, write-excel-file) into their bundle. Re-exported
 * here to keep the server barrel's public API unchanged. See issue #660.
 *
 * Note: `generateTools` no longer defaults its `tools` arg to `b4mTools` - that
 * default was the very edge that pulled the whole graph in. Callers pass their
 * tool map explicitly.
 */
export { generateTools, generateMcpTools, generateMcpToolsFromCache } from './toolGenerators';
export {
  generateCustomMcpTools,
  customMcpToolId,
  loadCustomMcpConnections,
  isReadOnlyCustomTool,
  isCustomToolOffered,
  CUSTOM_MCP_DATA_NOTICE,
  MAX_CUSTOM_TOOLS_PER_TURN,
  CUSTOM_MCP_OUTPUT_TOO_LARGE_BODY,
  CUSTOM_MCP_AWAITING_APPROVAL_PREFIX,
  customMcpResultBody,
  customMcpResultText,
  type CustomMcpToolHost,
  type CustomMcpListOptions,
  type CustomMcpConnectionOffer,
  type CustomMcpOfferedTool,
  type CustomMcpToolCallInput,
  type CustomMcpToolCallResult,
  type CustomMcpApprovalRequest,
} from './customMcpTools';

// Shared "confirmed empty" guard so the chat path (ToolBuilder) and agent path (loadAgentMcpTools) cannot drift.
export { MCP_EMPTY_TOOL_FETCH_TTL_MS, shouldLiveFetchTools, buildMcpToolCacheUpdate } from './mcpToolFetchCache';
export type { McpToolSchema } from './mcpToolFetchCache';
