import { FUNCTION_MCP_LIMITS, functionJsonBytes } from '@bike4mind/common';
import type { FunctionToolAnswer } from './functionMcpTools';
import type {
  CallableFunctionRunPayload,
  CallableFunctionRunResult,
  CallableFunctionToolJournalEntry,
  CallableFunctionToolRequest,
} from './runtimeParent';

/**
 * The dispatcher's side of `b4m_tools.call_tool`. The runtime has no route out and holds no credential, so a run
 * that asks for a tool stops with `tool_call_pending`; the call is made here (`functionMcpTools.ts` picks the
 * connection), and the function runs again from the start with every answer so far, which the glue replays in order
 * (`b4m-core/common/src/schemas/functionCallGlue.ts`). Only answers enter the sandbox.
 */

type CallPayload = Extract<CallableFunctionRunPayload, { op: 'call' }>;

/** A run result whose reason may also be one of the caller's codes, and this loop's two. */
export type FunctionToolRunResult<Reason extends string = string> = Omit<CallableFunctionRunResult, 'reason'> & {
  reason?: Reason | 'wait_exceeded' | 'tool_call_limit';
};

/** One run per call made, one to finish, and one spare; a runtime still asking after that is cut off. */
export const MAX_FUNCTION_TOOL_RUNS = FUNCTION_MCP_LIMITS.callsPerCall + 2;

/** Least wait (ms) a rerun starts with: about one cold runtime start, which a shorter wait would waste. */
export const MIN_FUNCTION_TOOL_RERUN_WAIT_MS = 2_000;

export interface FunctionToolRunOptions<Reason extends string> {
  /** Calls this function call may make: `FUNCTION_MCP_LIMITS.callsPerCall` unless lowered. */
  limit: number;
  /** When the caller's wait ends (epoch ms); every run and every tool call spends it. */
  deadline: number;
  /** Runs one payload within `waitMs`; never throws. */
  run: (payload: CallPayload, waitMs: number) => Promise<FunctionToolRunResult<Reason>>;
  /** Makes one tool call; refusals are answers, never throws. */
  callTool: (request: CallableFunctionToolRequest) => Promise<FunctionToolAnswer>;
}

export interface FunctionToolRunOutcome<Reason extends string> {
  result: FunctionToolRunResult<Reason>;
  /** Tool calls made, each one answered and journaled. */
  toolCalls: number;
}

const tooLarge: FunctionToolAnswer = { ok: false, reason: 'response_too_large' };
const timedOut = Symbol('timedOut');

async function within<T>(promise: Promise<T>, ms: number): Promise<T | typeof timedOut> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<typeof timedOut>(resolve => {
        timer = setTimeout(() => resolve(timedOut), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Runs the payload, making each tool call its runs ask for, until a run ends without asking. */
export async function runWithFunctionTools<Reason extends string>(
  payload: CallPayload,
  options: FunctionToolRunOptions<Reason>
): Promise<FunctionToolRunOutcome<Reason>> {
  const started = Date.now();
  const limit = Math.max(0, Math.min(options.limit, FUNCTION_MCP_LIMITS.callsPerCall));
  const timeoutMs = payload.limits?.timeoutMs;
  const journal: CallableFunctionToolJournalEntry[] = [];
  const elapsed = () => Date.now() - started;
  const waitExceeded = (): FunctionToolRunOutcome<Reason> => ({
    result: { outcome: 'timeout', reason: 'wait_exceeded', durationMs: elapsed() },
    toolCalls: journal.length,
  });
  // The caller's time limit bounds guest time across every run; each run's start is outside it, as for one run.
  let guestMs = 0;

  for (let runs = 1; ; runs++) {
    const waitMs = options.deadline - Date.now();
    if (waitMs <= 0 || (runs > 1 && waitMs < MIN_FUNCTION_TOOL_RERUN_WAIT_MS)) return waitExceeded();
    const timeLeftMs = timeoutMs === undefined ? waitMs : timeoutMs - guestMs;
    if (timeLeftMs < 1) {
      return { result: { outcome: 'timeout', durationMs: elapsed() }, toolCalls: journal.length };
    }
    const limits = { ...payload.limits, timeoutMs: Math.max(1, Math.floor(Math.min(timeLeftMs, waitMs))) };
    const result = await options.run({ ...payload, limits, tools: { limit, journal: [...journal] } }, waitMs);
    guestMs += Math.max(0, result.durationMs - (result.startMs ?? 0));
    if (result.outcome !== 'refused' || result.reason !== 'tool_call_pending') {
      return { result: { ...result, durationMs: elapsed() }, toolCalls: journal.length };
    }
    const { toolCall, ...rest } = result;
    // The glue answers a call past the limit itself; a runtime that still asks is refused here, whatever it sent.
    if (!toolCall || journal.length >= limit || runs >= MAX_FUNCTION_TOOL_RUNS) {
      return {
        result: { ...rest, outcome: 'refused', reason: 'tool_call_limit', durationMs: elapsed() },
        toolCalls: journal.length,
      };
    }
    const left = options.deadline - Date.now();
    if (left <= 0) return waitExceeded();
    const answer = await within(options.callTool(toolCall), left);
    if (answer === timedOut) return waitExceeded();
    let answerJson = JSON.stringify(answer);
    if (functionJsonBytes(answerJson) > FUNCTION_MCP_LIMITS.answerBytes) answerJson = JSON.stringify(tooLarge);
    journal.push({ request: toolCall.request, answer: answerJson });
  }
}
