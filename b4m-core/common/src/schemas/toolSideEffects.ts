import type { B4MLLMTools } from './llm';

/**
 * How much of the world a tool disturbs when it runs. This is the input the agent-mode
 * permission gate classifies on (see apps/workers/src/queueHandlers/agentExecutorUtils/
 * toolPermissions.ts); it is deliberately about blast radius, not about usefulness.
 *
 * - `none`     Reads only. Returns a computation or a public/read-only lookup. Nothing the
 *              user owns is written, nothing leaves on their behalf.
 * - `local`    Writes only in-conversation output the user can see and undo - an <artifact>
 *              block, a navigation suggestion, an /opti-gated __uiSideEffect. No storage
 *              write, no user-data mutation, no outbound call on the user's behalf.
 * - `external` Everything else: mutates stored user data, writes to generated-content
 *              storage, posts somewhere, or spawns another agent.
 *
 * Same-risk tools must be classified alike, or agent mode auto-runs one while pausing its
 * twin for approval. The OptiHashi group is the live example: all five share one surface and
 * one autonomous loop (decompose -> formulate -> schedule -> advance), so splitting them
 * would interrupt that loop at every step.
 *
 * WHY THIS LIVES IN `common` AND NOT ON `ToolDefinition`: the natural home for the
 * declaration is the tool descriptor at its implementation site, but every consumer of a
 * value from `services/llm/tools/index` drags the whole tool graph - jimp,
 * @aws-sdk/client-rekognition, write-excel-file - into its bundle (see the header of
 * `toolGenerators.ts` and issue #660). The permission gate must stay cheap to import. The
 * `Record<B4MLLMTools, ...>` annotation below is what replaces the descriptor field: adding
 * a name to `b4mLLMTools` without classifying it is a compile error, so a new tool can no
 * longer become an approval prompt by omission.
 */
export type ToolSideEffects = 'none' | 'local' | 'external';

/**
 * Every tool name in `b4mLLMTools`. Exhaustive by annotation - do not widen the type.
 */
const CORE_TOOL_SIDE_EFFECTS: Record<B4MLLMTools, ToolSideEffects> = {
  dice_roll: 'none',
  weather_info: 'none',
  web_search: 'none',
  web_fetch: 'none',
  wolfram_alpha: 'none',
  // Spends credits on its own nested LLM calls but writes nothing and acts on nobody's
  // behalf; it has run unprompted since agent mode shipped and is classified to match.
  deep_research: 'none',
  math_evaluate: 'none',
  current_datetime: 'none',
  current_model_details: 'none',
  prompt_enhancement: 'none',
  wikipedia_on_this_day: 'none',
  moon_phase: 'none',
  sunrise_sunset: 'none',
  iss_tracker: 'none',
  planet_visibility: 'none',
  search_knowledge_base: 'none',
  retrieve_knowledge_content: 'none',
  count_knowledge_base: 'none',
  describe_knowledge_base: 'none',
  list_my_data_lakes: 'none',
  chess_engine: 'none',
  fmp_financial_data: 'none',
  // Expands a stored instruction template into text for the next turn; writes nothing.
  skill: 'none',
  // Classifies text the caller already holds: no stored write, no outbound action on anyone's
  // behalf. Its spend is capped by the same up-front credit reservation the route uses, which is
  // why auto-allowing it is the same call deep_research makes.
  decide: 'none',

  // Emit an <artifact> block or a UI suggestion and nothing else.
  recharts: 'local',
  mermaid_chart: 'local',
  navigate_view: 'local',
  // Serializes a .ipynb into the observation; unlike excel_generation it does not persist
  // the file, so it stops at `local`.
  generate_jupyter_notebook: 'local',

  image_generation: 'external',
  edit_image: 'external',
  music_generation: 'external',
  audio_generation: 'external',
  video_generation: 'external',
  // Start generation jobs and rewrite the composition's shots and timeline.
  production_storyboard: 'external',
  production_generate_shot: 'external',
  production_add_audio: 'external',
  production_assemble: 'external',
  excel_generation: 'external',
  create_data_lake: 'external',
  save_content_to_data_lake: 'external',
  edit_file: 'external',
  blog_publish: 'external',
  blog_edit: 'external',
  blog_draft: 'external',
  delegate_to_agent: 'external',
  // Starts a Bob site read that bills the user's credits and publishes its report as them: a
  // stored write made on their behalf, unlike deep_research's spend, so agent mode asks first.
  bob_panel_read: 'external',
};

/**
 * Tool names that reach the pipeline from outside `b4mLLMTools` - the CLI tool set, the
 * Slack tool set, and premium-overlay tools supplied at runtime via the `externalTools`
 * merge. No enum to key off, so these get no compile-time exhaustiveness; an unlisted name
 * falls through to the gated default, which is the correct failure direction.
 */
const EXTERNAL_REGISTRY_SIDE_EFFECTS: Record<string, ToolSideEffects> = {
  // CLI reads
  file_read: 'none',
  glob_files: 'none',
  grep_search: 'none',
  recent_changes: 'none',
  check_shell_output: 'none',
  list_background_shells: 'none',
  lattice_query: 'none',
  lattice_explain: 'none',
  ask_user_question: 'local',

  // CLI writes
  create_file: 'external',
  edit_local_file: 'external',
  delete_file: 'external',
  bash_execute: 'external',
  write_shell_stdin: 'external',
  kill_background_shell: 'external',
  lattice_create_model: 'external',
  lattice_add_entity: 'external',
  lattice_set_value: 'external',
  lattice_create_rule: 'external',

  // Loop runs (pre-approved on headless loop runs by startAgentExecution)
  loop_ticket_list: 'none',
  loop_ticket_create: 'external',
  loop_ticket_update: 'external',
  loop_ticket_unsure: 'external',
  loop_ticket_split: 'external',
  loop_ticket_handoff: 'external',
  loop_oversee_status: 'none',
  loop_directive_issue: 'external',
  loop_directive_respond: 'external',
  loop_run_now: 'external',
  loop_resume: 'external',

  // Slack tool set
  slackbot_help: 'none',
  list_curated_files: 'none',
  notebook_status: 'none',
  share_curated_file: 'external',
  notebook_new: 'external',
  cancel_pending_action: 'external',

  // Premium overlay
  mission_status: 'none',
  optihashi_schedule: 'local',
  optihashi_formulate: 'local',
  optihashi_edit_problem: 'local',
  optihashi_decompose: 'local',
  optihashi_solve: 'local',
  send_slack_message: 'external',
  coordinate_task: 'external',
  code_execute: 'external',
};

const TOOL_SIDE_EFFECTS: Readonly<Record<string, ToolSideEffects>> = {
  ...CORE_TOOL_SIDE_EFFECTS,
  ...EXTERNAL_REGISTRY_SIDE_EFFECTS,
};

const SIDE_EFFECT_CLASSES: readonly ToolSideEffects[] = ['none', 'local', 'external'];

const UNSAFE_TOOL_NAMES: readonly string[] = ['__proto__', 'constructor', 'prototype'];

let contributedSideEffects: Readonly<Record<string, ToolSideEffects>> | null = null;

/** Why a contributed entry cannot be registered, or `null` when it can. Never throws. */
export function describeInvalidContributedToolSideEffect(name: string, value: unknown): string | null {
  if (name.length === 0) return 'empty tool name';
  if (UNSAFE_TOOL_NAMES.includes(name)) return `unsafe tool name "${name}"`;
  if (!SIDE_EFFECT_CLASSES.includes(value as ToolSideEffects)) return `invalid value for "${name}"`;
  if (Object.hasOwn(TOOL_SIDE_EFFECTS, name) && TOOL_SIDE_EFFECTS[name] !== value) {
    return `"${name}" conflicts with an existing classification`;
  }
  return null;
}

/**
 * Registers classifications for tools whose names live outside this package (the generated
 * glue passes the merged map from every contributing package). One-shot per process and frozen
 * afterwards: the permission gate must see the same table for the life of a run.
 *
 * - A value outside `none | local | external`, an empty or prototype-polluting key
 *   (`__proto__`, `constructor`, `prototype`), throws.
 * - A key core already classifies with a DIFFERENT value throws; the same value is skipped, so a
 *   contribution can mirror a core entry while the two are migrated.
 * - A name nobody classifies stays `undefined` from `getToolSideEffects` (fails closed).
 */
export function registerContributedToolSideEffects(map: Readonly<Record<string, ToolSideEffects>>): {
  registered: string[];
  skippedDuplicates: string[];
  table: Readonly<Record<string, ToolSideEffects>>;
} {
  if (contributedSideEffects !== null) {
    throw new Error('Contributed tool side effects are already registered');
  }

  const accepted: Record<string, ToolSideEffects> = {};
  const registered: string[] = [];
  const skippedDuplicates: string[] = [];

  for (const [name, value] of Object.entries(map)) {
    const problem = describeInvalidContributedToolSideEffect(name, value);
    if (problem !== null) {
      throw new Error(`Contributed tool side effects: ${problem}`);
    }
    if (Object.hasOwn(TOOL_SIDE_EFFECTS, name)) {
      skippedDuplicates.push(name);
      continue;
    }
    accepted[name] = value;
    registered.push(name);
  }

  contributedSideEffects = Object.freeze(accepted);
  return { registered, skippedDuplicates, table: contributedSideEffects };
}

/**
 * The declared blast radius of `toolName`, or `undefined` when nothing declares one -
 * an MCP tool, a premium-overlay tool nobody classified, a name from a registry this
 * module has never heard of. Callers treat `undefined` as "assume the worst".
 */
export function getToolSideEffects(toolName: string): ToolSideEffects | undefined {
  if (Object.hasOwn(TOOL_SIDE_EFFECTS, toolName)) {
    return TOOL_SIDE_EFFECTS[toolName];
  }
  if (contributedSideEffects !== null && Object.hasOwn(contributedSideEffects, toolName)) {
    return contributedSideEffects[toolName];
  }
  return undefined;
}

/** Test/introspection accessor. Prefer `getToolSideEffects` for lookups. */
export function listDeclaredToolSideEffects(): Readonly<Record<string, ToolSideEffects>> {
  return { ...(contributedSideEffects ?? {}), ...TOOL_SIDE_EFFECTS };
}

export type ToolPermissionResult = 'allowed' | 'denied' | 'needs_approval';

/**
 * The tools that spawn another agent. The agent executor exempts them from its permission gate
 * (the toolbelt decides whether they are offered at all) and the subagent gate in
 * ServerSubagentOrchestrator exempts them the same way: the child they spawn is gated in turn.
 */
export const DELEGATION_TOOLS = ['delegate_to_agent', 'coordinate_task'] as const;

/**
 * Classify whether a tool can be executed, needs approval, or is denied.
 *
 * Priority:
 * 1. Explicitly denied tools -> denied
 * 2. Explicitly approved tools -> allowed
 * 3. MCP tools (prefixed with mcp__) -> needs_approval regardless of any declaration:
 *    they are third-party and their risk is not knowable locally, so a declaration
 *    shipped alongside one would not be evidence of anything.
 * 4. Tools declaring `none` / `local` side effects -> allowed
 * 5. Everything else, including every undeclared tool -> needs_approval (safe default)
 *
 * Rule 4 is the inversion that matters: the classification lives next to the tool-name
 * enum and is exhaustive over it, so a read-only tool is correct the day it is added
 * rather than the day someone notices it prompting in production.
 *
 * Shared by the agent executor's interactive gate (apps/workers/.../toolPermissions.ts)
 * and the non-interactive subagent gate (ServerSubagentOrchestrator) - the two must agree.
 */
export function classifyToolPermission(
  toolName: string,
  approvedTools: readonly string[],
  deniedTools: readonly string[]
): ToolPermissionResult {
  if (deniedTools.includes(toolName)) {
    return 'denied';
  }

  if (approvedTools.includes(toolName)) {
    return 'allowed';
  }

  if (toolName.startsWith('mcp__')) {
    return 'needs_approval';
  }

  const sideEffects = getToolSideEffects(toolName);
  if (sideEffects === 'none' || sideEffects === 'local') {
    return 'allowed';
  }

  return 'needs_approval';
}
