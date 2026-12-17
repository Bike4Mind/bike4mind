/**
 * Project an `AgentExecutionTrace` onto the published snake_case status shape.
 *
 * Shared by `GET /api/v1/agent-executions/{id}` and `POST .../{id}/cancel`, which
 * return the same body, so the two cannot disagree on the wire shape.
 */

import { visibleReplyText, type AgentExecutionStatusResponse, type AgentExecutionStep } from '@bike4mind/common';
import type { AgentExecutionTrace } from '@bike4mind/server-utils/utils/loadAgentExecutionTrace';

// `visibleReplyText` keeps interior whitespace for slot joining, so whatever follows a
// stripped </think> would otherwise lead the published text.
const publicText = (text: string): string => visibleReplyText(text).trim();

export function toAgentExecutionStatusResponse(trace: AgentExecutionTrace): AgentExecutionStatusResponse {
  const answer = trace.answer === null ? null : publicText(trace.answer);
  const finalText = (content: string): string =>
    answer !== null && content === trace.answer ? answer : publicText(content);

  // Public projection of the internal step shape: the published trace is deliberately
  // narrower than `IAgentStep` (no token usage, no confidence telemetry) so those stay
  // free to change without a breaking API change.
  //
  // The stored answer and final_answer step carry the adapter's inlined reasoning
  // (<think> spans), which the UI hides with the same `visibleReplyText` rule. Thought
  // steps are reasoning by design and stay raw; observation content was already blanked for a share holder by the loader.
  const steps: AgentExecutionStep[] = trace.steps.map(step => ({
    type: step.type,
    content: step.type === 'final_answer' ? finalText(step.content) : step.content,
    ...(step.metadata?.iteration != null ? { iteration: step.metadata.iteration } : {}),
    ...(step.metadata?.toolName ? { tool_name: step.metadata.toolName } : {}),
  }));

  return {
    id: trace.id,
    status: trace.status,
    session_id: trace.sessionId,
    answer,
    error: trace.error,
    steps,
    total_iterations: trace.totalIterations,
    step_progress: trace.stepProgress,
    created_at: trace.createdAt.toISOString(),
    updated_at: trace.updatedAt.toISOString(),
  };
}
