import { ChatModels, type ReasoningEffort } from '@bike4mind/common';

/**
 * Request shaping for SubQ Savant (api.subq.ai Chat Completions). Kept out of subqBackend's
 * transport for the same reason kimiParams and deepseekParams are: every "which parameter does
 * this model accept" rule is one pure function with a test next to it.
 *
 * SubQ is OpenAI-compatible in envelope. What differs, each a 400 rather than a soft degradation:
 * temperature is fixed at 1, reasoning cannot be turned off, the output budget is `max_tokens`
 * (shared by reasoning and answer), `tool_choice` takes only auto/none, and logprobs, logit_bias,
 * web_search_options, functions/function_call and audio are rejected.
 * @see https://docs.subq.ai/endpoints/chat-completions-api/
 */

/** Every Savant id this build ships. The floating subq-savant-latest alias is not here on purpose. */
export const SUBQ_MODELS: ReadonlySet<string> = new Set<string>([
  ChatModels.SUBQ_SAVANT_1_4,
  ChatModels.SUBQ_SAVANT_1_5,
]);

export const isSubqModel = (model: string): boolean => SUBQ_MODELS.has(model);

export type SubqEffort = 'low' | 'high' | 'max';

/** Bike4Mind values for the three distinct Savant effort levels. */
export const SUBQ_CHAT_REASONING_EFFORTS = ['low', 'high', 'xhigh'] as const satisfies readonly ReasoningEffort[];

/**
 * B4M's six-level effort onto SubQ's three. 'none' maps to 'low', not to omission: SubQ cannot
 * turn reasoning off ('none' is a 400), and omitting the parameter means its default of 'high',
 * which would bill more reasoning than a caller asking for none expects.
 */
export function toSubqEffort(effort: ReasoningEffort | undefined): SubqEffort | undefined {
  switch (effort) {
    case 'none':
    case 'minimal':
    case 'low':
      return 'low';
    case 'medium':
    case 'high':
      return 'high';
    case 'xhigh':
      return 'max';
    default:
      return undefined;
  }
}

export interface SubqReasoningInput {
  /** ICompletionOptions.thinking - budget_tokens has no SubQ equivalent and is dropped. */
  thinking?: { enabled: boolean; budget_tokens?: number };
  reasoningEffort?: ReasoningEffort;
}

/**
 * `reasoning_effort` for one turn, or an empty object to leave SubQ's default ('high'). An explicit
 * effort wins; a turn that asked for thinking OFF gets 'low', the least reasoning SubQ can do.
 */
export function subqReasoningParams(model: string, input: SubqReasoningInput = {}): Record<string, unknown> {
  if (!isSubqModel(model)) return {};
  const effort = toSubqEffort(input.reasoningEffort) ?? (input.thinking?.enabled === false ? 'low' : undefined);
  return effort ? { reasoning_effort: effort } : {};
}

/**
 * Sampling parameters. Temperature is never sent: Savant samples at 1 and rejects any other value
 * (NO_TEMPERATURE_MODELS lists both ids so the picker stops offering it). `top_p` and the penalties
 * are accepted; `n` is left out because the tool loop and streaming read one choice.
 */
export function subqSamplingParams(input: {
  topP?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
}): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  if (input.topP !== undefined) params.top_p = input.topP;
  if (input.presencePenalty !== undefined) params.presence_penalty = input.presencePenalty;
  if (input.frequencyPenalty !== undefined) params.frequency_penalty = input.frequencyPenalty;
  return params;
}

export type SubqToolChoice = 'auto' | 'none' | 'required' | { type: 'function'; function: { name: string } };

/**
 * SubQ takes only 'auto' or 'none'. A forced tool ('required', or a named function) degrades to
 * 'auto' rather than being dropped: the caller still wants the tools offered.
 */
export function subqToolChoice(choice: SubqToolChoice | undefined): 'auto' | 'none' | undefined {
  if (choice === undefined) return undefined;
  return choice === 'none' ? 'none' : 'auto';
}

/** `stop`, capped at the 4 sequences SubQ accepts. */
export function subqStopSequences(stop: string | string[] | null | undefined): string | string[] | undefined {
  if (stop === null || stop === undefined) return undefined;
  return Array.isArray(stop) ? stop.slice(0, 4) : stop;
}

/** The encrypted reasoning SubQ returns: an opaque string starting `rt1.`. Never parse or display it. */
export const SUBQ_REASONING_PREFIX = 'rt1.';

/** True for a string that looks like SubQ's encrypted reasoning, so it can be kept out of any text channel. */
export const isSubqEncryptedReasoning = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith(SUBQ_REASONING_PREFIX);
