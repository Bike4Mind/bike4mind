import type { LiveToolStep, ToolStarted } from '@bike4mind/common';
import type { CompletionInfo } from '@bike4mind/llm-adapters';

type LiveToolUse = NonNullable<CompletionInfo['toolsUsed']>[number];

/** Longest string kept inside a step's parameters, in characters. */
export const MAX_STEP_STRING_CHARS = 200;
/** Largest serialized parameters of one step, in characters. Over it the step is sent without any. */
export const MAX_STEP_PARAMETERS_CHARS = 1_000;
/** Largest serialized parameters of all steps in one frame, in characters; the newest steps come first. */
export const MAX_FRAME_PARAMETERS_CHARS = 16_000;
const CUT_MARKER = '...';

/**
 * The tool steps of the turn in progress, for the streaming websocket frames. Each frame repeats
 * every step so far, so parameters are capped and a step's result or error text is never included.
 *
 * `quest.promptMeta.functionCalls` cannot serve here: a callback without `toolsUsed` empties it
 * mid-turn, and it does not hold a call the model is still writing.
 */
export class LiveToolSteps {
  /** The adapter's own array: recordToolResult stamps `success` on its entries in place. */
  private toolsUsed: readonly LiveToolUse[] = [];
  /** Calls the model has begun writing that are not in `toolsUsed` yet. */
  private started: ToolStarted[] = [];
  /** How many `toolsUsed` entries have already replaced their `started` one. */
  private reconciled = 0;
  private lastShape = '';
  private readonly parameters = new WeakMap<LiveToolUse, { source: string; value: Record<string, unknown> }>();

  /** Takes one adapter callback; true when a step was added or changed status since the last call. */
  observe(info: Pick<CompletionInfo, 'toolsUsed' | 'toolStarted'> | undefined): boolean {
    if (info?.toolsUsed) {
      this.toolsUsed = info.toolsUsed;
      this.reconcile();
    }
    const started = info?.toolStarted;
    if (started && !this.isKnown(started)) this.started.push(started);

    const shape = JSON.stringify([this.toolsUsed.map(call => [call.name, call.success]), this.started]);
    const changed = shape !== this.lastShape;
    this.lastShape = shape;
    return changed && this.toolsUsed.length + this.started.length > 0;
  }

  /** A retry or a fallback model starts the reply over. */
  reset(): void {
    this.toolsUsed = [];
    this.started = [];
    this.reconciled = 0;
    this.lastShape = '';
  }

  /** Names of the calls still open, and how many have finished. */
  counts(): { running: string[]; finished: number } {
    this.reconcile();
    const open = this.toolsUsed.filter(call => call.success === undefined);
    return {
      running: [...open, ...this.started].map(call => call.name),
      finished: this.toolsUsed.length - open.length,
    };
  }

  toFrame(): LiveToolStep[] {
    this.reconcile();
    let budget = MAX_FRAME_PARAMETERS_CHARS;
    const steps = [...this.toolsUsed].reverse().map((call): LiveToolStep => {
      const parameters = this.parametersOf(call);
      const size = JSON.stringify(parameters).length;
      const fits = size <= budget;
      if (fits) budget -= size;
      return {
        ...(call.id ? { id: call.id } : {}),
        name: call.name,
        parameters: fits ? parameters : {},
        ...(call.success === undefined ? {} : { success: call.success }),
        status: call.success === undefined ? 'running' : call.success ? 'done' : 'error',
      };
    });
    return [
      ...steps.reverse(),
      ...this.started.map(({ id, name }): LiveToolStep => ({
        ...(id ? { id } : {}),
        name,
        parameters: {},
        status: 'running',
      })),
    ];
  }

  private isKnown({ id }: ToolStarted): boolean {
    return !!id && [...this.toolsUsed, ...this.started].some(call => call.id === id);
  }

  /** The array grows in place, so a frame can be built before the callback that announces a new entry. */
  private reconcile(): void {
    for (const call of this.toolsUsed.slice(this.reconciled)) this.dropStarted(call);
    this.reconciled = this.toolsUsed.length;
  }

  /** The whole call replaces its started entry: by id, or by name when the provider gave none. */
  private dropStarted(call: LiveToolUse): void {
    const at = this.started.findIndex(entry => (entry.id ? entry.id === call.id : entry.name === call.name));
    if (at >= 0) this.started.splice(at, 1);
  }

  /** Cached per call: frames go out several times a second and arguments can hold a whole document. */
  private parametersOf(call: LiveToolUse): Record<string, unknown> {
    const source = call.arguments ?? '';
    const cached = this.parameters.get(call);
    if (cached?.source === source) return cached.value;
    const value = slimParameters(source);
    this.parameters.set(call, { source, value });
    return value;
  }
}

function slimParameters(source: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source || '{}');
  } catch {
    // Malformed arguments are logged where the settled functionCalls are built.
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const slim = cutStrings(parsed) as Record<string, unknown>;
  return JSON.stringify(slim).length <= MAX_STEP_PARAMETERS_CHARS ? slim : {};
}

function cutStrings(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.length > MAX_STEP_STRING_CHARS ? value.slice(0, MAX_STEP_STRING_CHARS) + CUT_MARKER : value;
  }
  if (Array.isArray(value)) return value.map(cutStrings);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, cutStrings(entry)]));
  }
  return value;
}
