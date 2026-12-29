import { redactLogValue } from '@bike4mind/observability';
import type { ITurnDiagnostics, TurnStopCause } from '@bike4mind/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { emitStreamingCount } = vi.hoisted(() => ({ emitStreamingCount: vi.fn() }));
vi.mock('./streamingMetrics', async importOriginal => ({
  ...(await importOriginal<typeof import('./streamingMetrics')>()),
  emitStreamingCount,
}));

import {
  buildTurnSummary,
  CHAT_TURN_SUMMARY_MESSAGE,
  CHAT_TURN_WITHOUT_REPLY_METRIC,
  describeTurnFailure,
  diagnoseTurn,
  logTurnSummary,
  type TurnSummaryFacts,
} from './turnSummary';

const diagnostics = (overrides: Partial<ITurnDiagnostics> = {}): ITurnDiagnostics => ({
  observedMs: 400_000,
  phase: 'finishing',
  phaseMs: { preparing: 2_000, thinking: 398_000 },
  attempts: 1,
  quietMs: 500,
  reportsKeepalive: true,
  longestSignalGapMs: 15_000,
  longestSilenceMs: 400_000,
  charsShown: 0,
  ...overrides,
});

const facts = (overrides: Partial<TurnSummaryFacts> = {}): TurnSummaryFacts => ({
  questId: 'quest-1',
  sessionId: 'session-1',
  status: 'done',
  diagnostics: diagnostics(),
  replyChars: 0,
  hasOtherOutput: false,
  toolCallCount: 0,
  ...overrides,
});

const stop = (cause: TurnStopCause) => ({ cause, at: new Date() });

describe('diagnoseTurn', () => {
  it.each<[string, Partial<TurnSummaryFacts>, string]>([
    ['text', { replyChars: 10 }, 'answered'],
    ['an image and no text', { hasOtherOutput: true }, 'answered'],
    [
      'stopped with text on screen',
      { status: 'stopped', stop: stop('user_stop'), diagnostics: diagnostics({ phase: 'writing', charsShown: 9 }) },
      'cut_off_mid_reply',
    ],
    [
      'stopped while silently thinking',
      { status: 'stopped', stop: stop('user_stop'), diagnostics: diagnostics({ phase: 'thinking' }) },
      'no_reply_thinking',
    ],
    [
      'stopped on a dead stream',
      { status: 'stopped', stop: stop('user_stop'), diagnostics: diagnostics({ phase: 'thinking', quietMs: 90_000 }) },
      'no_reply_stream_dead',
    ],
    [
      'quiet on a backend that reports no keepalives',
      {
        stop: stop('timeout'),
        diagnostics: diagnostics({ phase: 'waiting_for_model', quietMs: 90_000, reportsKeepalive: false }),
      },
      'no_reply_awaiting_model',
    ],
    [
      'quiet during a long tool run',
      { stop: stop('user_stop'), diagnostics: diagnostics({ phase: 'tool_call', quietMs: 90_000 }) },
      'no_reply_tool_call',
    ],
    [
      'stopped before start',
      { stop: stop('user_stop'), diagnostics: diagnostics({ phase: 'preparing' }) },
      'no_reply_preparing',
    ],
    ['failed after the model', { stop: stop('failed') }, 'no_reply_finishing'],
    ['refused', { stop: stop('refused'), diagnostics: diagnostics({ phase: 'preparing' }) }, 'no_reply_refused'],
    [
      'an error reply',
      { stop: stop('failed'), replyChars: 40, diagnostics: diagnostics({ phase: 'thinking' }) },
      'no_reply_thinking',
    ],
    ['a budget spent on thinking', { finishReason: 'max_tokens' }, 'empty_budget_spent'],
    ['a model refusal', { finishReason: 'refusal' }, 'empty_model_refusal'],
    ['text we removed', { diagnostics: diagnostics({ charsShown: 30 }) }, 'empty_text_removed'],
    ['nothing at all', { finishReason: 'end_turn' }, 'empty_unexplained'],
  ])('%s', (_name, overrides, expected) => {
    expect(diagnoseTurn(facts(overrides))).toBe(expected);
  });
});

describe('describeTurnFailure', () => {
  it('keeps labels and the provider request id, never the message', () => {
    const error = Object.assign(new Error('MARKER quoted prompt'), { status: 529, requestID: 'req_1' });
    const failure = describeTurnFailure(error, 'model-a');
    expect(failure).toMatchObject({ httpStatus: 529, providerRequestId: 'req_1' });
    expect(JSON.stringify(failure)).not.toContain('MARKER');
  });
});

describe('logTurnSummary', () => {
  beforeEach(() => emitStreamingCount.mockClear());

  it('writes one line and counts a turn that left the user without a reply', () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    logTurnSummary(facts({ stop: stop('user_stop'), diagnostics: diagnostics({ phase: 'thinking' }) }), logger);

    expect(logger.info).toHaveBeenCalledExactlyOnceWith(
      CHAT_TURN_SUMMARY_MESSAGE,
      expect.objectContaining({ questId: 'quest-1', diagnosis: 'no_reply_thinking', stopCause: 'user_stop' })
    );
    expect(emitStreamingCount).toHaveBeenCalledWith(
      CHAT_TURN_WITHOUT_REPLY_METRIC,
      { Diagnosis: 'no_reply_thinking' },
      logger
    );
  });

  it('does not count an answered turn', () => {
    logTurnSummary(facts({ replyChars: 5 }), { info: vi.fn(), warn: vi.fn() });
    expect(emitStreamingCount).not.toHaveBeenCalled();
  });

  it('uses field names the log redactor leaves readable', () => {
    const summary = buildTurnSummary(
      facts({
        stop: stop('timeout'),
        failure: { reason: 'overloaded', httpStatus: 529, providerRequestId: 'req_1' },
        finishReason: 'end_turn',
        model: 'model-a',
        requestedModel: 'model-b',
        effort: 'high',
        firstVisibleMs: 1,
        usage: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4 },
        creditsUsed: 5,
        timing: { queueMs: 1, contextBuildMs: 2, semaphoreWaitMs: 3, totalMs: 4, retries: [], fallbackHops: 0 },
        diagnostics: diagnostics({
          firstEventMs: 1,
          lastEventMs: 2,
          lastSignalMs: 3,
          firstThinkingMs: 4,
          delivery: { frames: 1, noConnectionFrames: 0, failedFrames: 0, maxFrameBytes: 10, lastDeliveredMs: 5 },
        }),
      })
    );
    expect(redactLogValue(summary)).toEqual(summary);
  });
});
