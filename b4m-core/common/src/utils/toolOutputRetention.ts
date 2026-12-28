/**
 * How long the server may keep a tool's output.
 *
 * - `conversation` (the default): the output is part of the chat or agent-run record and is deleted
 *   with it.
 * - `turn`: the output feeds the model for the turn or run step that produced it and is never
 *   written to the database. Every server save of a chat turn (saveQuest in ChatCompletionProcess)
 *   and of an agent run (the checkpoint/steps/result writers in AgentExecutionModel) swaps it for
 *   {@link turnScopedOutputPlaceholder}, so a later turn or a resumed run sees the placeholder and
 *   calls the tool again.
 *
 * Neither level allows a tool's output into data lakes, memory, indexes or caches; that is a
 * property of those pipelines, not of this setting.
 */
export type ToolOutputRetention = 'turn' | 'conversation';

export type ToolOutputRetentionRegistry = Readonly<Record<string, ToolOutputRetention>>;

/** Tool name -> retention level. A tool absent here is `conversation`. */
export const TOOL_OUTPUT_RETENTION: ToolOutputRetentionRegistry = {
  // Slack content is used for the turn that read it and never stored.
  search_messages: 'turn',
  read_message: 'turn',
  read_thread: 'turn',
  find_user: 'turn',
};

export function isTurnScopedToolOutput(
  toolName: string | undefined,
  registry: ToolOutputRetentionRegistry = TOOL_OUTPUT_RETENTION
): boolean {
  return toolName !== undefined && Object.hasOwn(registry, toolName) && registry[toolName] === 'turn';
}

export function turnScopedOutputPlaceholder(toolName: string): string {
  return `[The output of ${toolName} is used for one turn only and was not saved. Call ${toolName} again if you need it.]`;
}

function hasTurnScopedEntry(registry: ToolOutputRetentionRegistry): boolean {
  return Object.values(registry).includes('turn');
}

type RetainableFunctionCall = { name?: string; returnValue?: unknown; error?: unknown };

/**
 * `promptMeta.functionCalls` with each turn-scoped call's `returnValue` and `error` replaced.
 * Returns the input array itself when nothing needs redacting, and never mutates it: the live
 * quest keeps the raw values for the rest of the turn.
 */
export function redactTurnScopedFunctionCalls<T extends RetainableFunctionCall>(
  functionCalls: T[],
  registry: ToolOutputRetentionRegistry = TOOL_OUTPUT_RETENTION
): T[] {
  if (!functionCalls.some(call => isTurnScopedToolOutput(call.name, registry))) return functionCalls;
  return functionCalls.map(call => {
    if (!isTurnScopedToolOutput(call.name, registry)) return call;
    const placeholder = turnScopedOutputPlaceholder(call.name as string);
    return {
      ...call,
      ...(call.returnValue !== undefined ? { returnValue: placeholder } : {}),
      ...(call.error !== undefined ? { error: placeholder } : {}),
    };
  });
}

type RetainableAgentStep = { type?: string; content?: unknown; metadata?: { toolName?: string } | null };

/** Agent trace steps with each turn-scoped tool's observation content replaced. Never mutates the input. */
export function redactTurnScopedAgentSteps<T extends RetainableAgentStep>(
  steps: T[],
  registry: ToolOutputRetentionRegistry = TOOL_OUTPUT_RETENTION
): T[] {
  return steps.map(step => {
    const toolName = step.metadata?.toolName;
    if (step.type !== 'observation' || !isTurnScopedToolOutput(toolName, registry)) return step;
    return { ...step, content: turnScopedOutputPlaceholder(toolName as string) };
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Tool-call ids of turn-scoped calls, across the provider message shapes agent checkpoints hold:
 * Anthropic-canonical `tool_use` content blocks and OpenAI-style `assistant.tool_calls`.
 */
function collectTurnScopedCallIds(messages: unknown[], registry: ToolOutputRetentionRegistry): Map<string, string> {
  const ids = new Map<string, string>();
  for (const message of messages) {
    if (!isRecord(message)) continue;
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (isRecord(block) && block.type === 'tool_use' && typeof block.id === 'string') {
          const name = typeof block.name === 'string' ? block.name : undefined;
          if (isTurnScopedToolOutput(name, registry)) ids.set(block.id, name as string);
        }
      }
    }
    if (Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        if (!isRecord(call) || typeof call.id !== 'string' || !isRecord(call.function)) continue;
        const name = typeof call.function.name === 'string' ? call.function.name : undefined;
        if (isTurnScopedToolOutput(name, registry)) ids.set(call.id, name as string);
      }
    }
  }
  return ids;
}

/**
 * Shorter outputs ("[]", "No results") are too common to match by value without replacing another
 * tool's identical result, and carry no content worth redacting.
 */
const MIN_FALLBACK_OUTPUT_LENGTH = 24;

/**
 * Replaces every string in `value` that exactly equals one of `rawOutputs`. The fallback for a
 * message shape the id match does not know: the observation is passed to the model verbatim, so
 * an exact match finds it wherever a backend stored it.
 */
function replaceRawOutputs(value: unknown, rawOutputs: Map<string, string>): unknown {
  if (typeof value === 'string') return rawOutputs.get(value) ?? value;
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map(item => {
      const replaced = replaceRawOutputs(item, rawOutputs);
      if (replaced !== item) changed = true;
      return replaced;
    });
    return changed ? next : value;
  }
  if (isRecord(value)) {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const replaced = replaceRawOutputs(item, rawOutputs);
      if (replaced !== item) changed = true;
      next[key] = replaced;
    }
    return changed ? next : value;
  }
  return value;
}

/**
 * Model-history messages with each turn-scoped tool result replaced, matched by tool-call id and,
 * as a fallback, by exact equality with an output in `rawOutputs` (tool output text -> tool name).
 * Never mutates the input.
 */
export function redactTurnScopedMessages(
  messages: unknown[],
  rawOutputs: ReadonlyMap<string, string> = new Map(),
  registry: ToolOutputRetentionRegistry = TOOL_OUTPUT_RETENTION
): unknown[] {
  const callIds = collectTurnScopedCallIds(messages, registry);
  const byId = messages.map(message => {
    if (!isRecord(message)) return message;
    if (message.role === 'tool') {
      // Ollama tool messages carry the tool's name and no call id.
      const name =
        (typeof message.tool_call_id === 'string' ? callIds.get(message.tool_call_id) : undefined) ??
        [message.tool_name, message.name].find(
          (candidate): candidate is string =>
            typeof candidate === 'string' && isTurnScopedToolOutput(candidate, registry)
        );
      if (name !== undefined) return { ...message, content: turnScopedOutputPlaceholder(name) };
    }
    if (!Array.isArray(message.content)) return message;
    let changed = false;
    const content = message.content.map(block => {
      if (!isRecord(block) || block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') return block;
      const name = callIds.get(block.tool_use_id);
      if (name === undefined) return block;
      changed = true;
      return { ...block, content: turnScopedOutputPlaceholder(name) };
    });
    return changed ? { ...message, content } : message;
  });

  const placeholders = new Map<string, string>();
  for (const [output, name] of rawOutputs) {
    if (output.length >= MIN_FALLBACK_OUTPUT_LENGTH) placeholders.set(output, turnScopedOutputPlaceholder(name));
  }
  return placeholders.size > 0 ? (replaceRawOutputs(byId, placeholders) as unknown[]) : byId;
}

/**
 * An agent-run document fragment (a checkpoint, a final result, or both: anything carrying
 * `steps` and/or `messages`) with every turn-scoped tool output replaced. The observation steps
 * double as the raw-output list for the message fallback. Never mutates the input.
 */
export function redactTurnScopedAgentState<T>(
  state: T,
  registry: ToolOutputRetentionRegistry = TOOL_OUTPUT_RETENTION
): T {
  if (!isRecord(state) || !hasTurnScopedEntry(registry)) return state;
  const steps = Array.isArray(state.steps) ? (state.steps as RetainableAgentStep[]) : [];
  const rawOutputs = new Map<string, string>();
  for (const step of steps) {
    const toolName = step.metadata?.toolName;
    if (step.type === 'observation' && typeof step.content === 'string' && isTurnScopedToolOutput(toolName, registry)) {
      rawOutputs.set(step.content, toolName as string);
    }
  }
  const next: Record<string, unknown> = { ...state };
  if (Array.isArray(state.steps)) next.steps = redactTurnScopedAgentSteps(steps, registry);
  if (Array.isArray(state.messages)) next.messages = redactTurnScopedMessages(state.messages, rawOutputs, registry);
  return next as T;
}
