import type { ICompletionOptionTools } from '@bike4mind/llm-adapters';
import { isErrorToolResult } from './toolFailureGuard';

/**
 * Records tool runs where they execute, because some adapters report a call only with the round after
 * it, which a stopped turn never reaches. Never reset between attempts: a run's effects outlive one.
 */
export function createToolRunTracker() {
  let started = 0;
  let failed = 0;
  return {
    /** True when a run succeeded or is still in flight. */
    mayHaveSucceeded: () => started > failed,
    apply: (tools: ICompletionOptionTools[]): ICompletionOptionTools[] =>
      tools.map(tool => ({
        ...tool,
        toolFn: async (parameters, apiKey) => {
          started++;
          try {
            const result = await tool.toolFn(parameters, apiKey);
            if (isErrorToolResult(result)) failed++;
            return result;
          } catch (error) {
            failed++;
            throw error;
          }
        },
      })),
  };
}
