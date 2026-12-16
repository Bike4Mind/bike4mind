import { getAvailableModels, getLlmByModel, LlmTimeoutError, SafetyRefusalError } from '@bike4mind/llm-adapters';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildMementoExtractionPrompt, MementoEvaluationService } from './MementoEvaluationService';

const llmMocks = vi.hoisted(() => ({ complete: vi.fn() }));
const modelInfo = { id: 'test-model', backend: 'openai' };
vi.mock('@bike4mind/llm-adapters', async () => ({
  ...(await import('../../../llm-adapters/src/llmTimeoutErrors')),
  ...(await import('../../../llm-adapters/src/llmRefusalErrors')),
  getAvailableModels: vi.fn(async () => [modelInfo]),
  getLlmByModel: vi.fn(() => ({ complete: llmMocks.complete })),
}));

/**
 * The extraction prompt is the highest-leverage text in the memory system, and its quality is invisible
 * from anywhere else: a memento written as narration retrieves EXACTLY as well as one written as a fact.
 * That is measured, not assumed - filler ("The user shared that...") appears in every memento, so it is
 * common-mode in the embedding and cancels in the cosine. Stripping it moved hit@8 by 1.8 points and
 * MRR by 0.003. No retrieval metric will ever catch this going wrong.
 *
 * What it costs is the thing the user actually experiences. Blind-judged over 18 real questions against a
 * real 182-fact corpus, answers built from narration-style memories lost 13-1 to the same memories with
 * the narration stripped - "repetitive", "awkwardly inflated", "preachy" - because the assistant is
 * reading a transcript back under a heading that says KNOWN FACTS ABOUT THE USER.
 */

// The fact-style guidance is gated behind `factStyle` (V2 only); with V2 off the prompt is main's.
const prompt = buildMementoExtractionPrompt('I live in Austin', { factStyle: true });

describe('memento extraction prompt', () => {
  it('carries the user prompt it was asked to evaluate', () => {
    expect(prompt).toContain('I live in Austin');
  });

  it('omits the fact-style guidance in the default (V1 flag-off) prompt', () => {
    // V1 (flag-off) must get main's prompt byte-for-byte; the fact-style block is V2-only.
    const v1Prompt = buildMementoExtractionPrompt('I live in Austin');
    expect(v1Prompt).not.toMatch(/HOW TO WRITE THE SUMMARY/);
    expect(v1Prompt).not.toMatch(/do not shred one memento/i);
    expect(v1Prompt).toContain('Brief one-sentence summary of this specific piece of information');
  });

  it('forbids narrating the conversation instead of stating the fact', () => {
    // 58% of the legacy corpus described what the ASSISTANT did ("The assistant correctly informs the
    // user that an octagon has eight sides") - stored, and injected, as a known fact about the user.
    expect(prompt).toMatch(/NEVER write/);
    expect(prompt).toMatch(/The user said\/shared\/asked\/mentioned/);
    expect(prompt).toMatch(/the assistant is not a fact about the user/i);
  });

  it('forbids hedging - state the fact or drop it', () => {
    // "conducts discovery calls, suggesting a role in sales" is a guess wearing a fact's clothes, and it
    // also sits measurably further from a plain question than "works in sales" does.
    expect(prompt).toMatch(/hedging\. State it or drop it/i);
  });

  it('tells the model to keep a fact whole rather than shred it into fragments', () => {
    // Over-atomizing is the opposite failure and it is NOT free: splitting a real corpus into 2.8x more,
    // narrower facts dropped hit@8 from 98.8% to 83.2% on broad questions, because each fragment carries
    // only a slice of what the user was actually asking about.
    expect(prompt).toMatch(/do not shred one memento into many fragments/i);
  });

  it('still refuses to store a knowledge question as a memory', () => {
    expect(prompt).toMatch(/DO NOT mark as personal/i);
    expect(prompt).toMatch(/What is React/);
  });
});

describe('MementoEvaluationService usage reporting', () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), updateMetadata: vi.fn() };
  const completionInfo = { inputTokens: 120, outputTokens: 40 };

  const respondWith = (text: string) =>
    llmMocks.complete.mockImplementation(async (_m, _msgs, _opts, cb) => {
      await cb([text], completionInfo);
    });

  const evaluate = (onUsage: Parameters<MementoEvaluationService['evaluate']>[0]['onUsage']) =>
    new MementoEvaluationService(logger as never).evaluate({
      apiKeyTable: {} as never,
      model: 'test-model' as never,
      prompt: 'I live in Austin',
      onUsage,
    });

  beforeEach(() => vi.clearAllMocks());

  it('reports the provider usage of the evaluation call', async () => {
    respondWith('{"isPersonal": true, "mementos": [{"importance": 6, "summary": "Lives in Austin"}]}');
    const onUsage = vi.fn();

    const result = await evaluate(onUsage);

    expect(result).toHaveLength(1);
    expect(onUsage).toHaveBeenCalledExactlyOnceWith({
      modelInfo,
      completionInfo,
      startTime: expect.any(Number),
    });
  });

  it('reports usage even when the output is not personal or does not parse', async () => {
    respondWith('not json at all');
    const onUsage = vi.fn();

    expect(await evaluate(onUsage)).toBeNull();
    expect(onUsage).toHaveBeenCalledOnce();
  });

  it('keeps the evaluation result when usage reporting throws', async () => {
    respondWith('{"isPersonal": true, "mementos": [{"importance": 6, "summary": "Lives in Austin"}]}');

    const result = await evaluate(() => Promise.reject(new Error('ledger down')));

    expect(result).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledWith('Failed to record memento evaluation usage', expect.any(Error));
  });
});

describe('MementoEvaluationService failure-only observation', () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), updateMetadata: vi.fn() };
  const run = (onFailureUsage = vi.fn(), onUsage = vi.fn()) =>
    new MementoEvaluationService(logger as never).evaluate({
      apiKeyTable: {} as never,
      model: 'test-model' as never,
      prompt: 'private prompt',
      onFailureUsage,
      onUsage,
    });

  beforeEach(() => vi.clearAllMocks());

  it('retains last defined snapshots, including zero, and rethrows the identical provider error to the old catch', async () => {
    const error = new Error('provider failure');
    const first = { inputTokens: 100, outputTokens: 5, cacheReadInputTokens: 20 };
    llmMocks.complete.mockImplementation(async (_model, _messages, _options, cb) => {
      await cb(['private response'], first);
      await cb([], { inputTokens: 120, outputTokens: 0, cacheReadInputTokens: undefined });
      await cb([], {});
      first.inputTokens = 999;
      throw error;
    });
    const onFailureUsage = vi.fn();
    const onUsage = vi.fn();
    expect(await run(onFailureUsage, onUsage)).toBeNull();
    expect(onUsage).not.toHaveBeenCalled();
    expect(onFailureUsage).toHaveBeenCalledTimes(1);
    expect(onFailureUsage.mock.calls[0][0]).toMatchObject({
      completionInfo: { inputTokens: 120, outputTokens: 0, cacheReadInputTokens: 20 },
      status: 'error',
    });
    expect(onFailureUsage.mock.calls[0][0].completionInfo).not.toHaveProperty('thinking');
    expect(logger.warn).toHaveBeenLastCalledWith('Failed to evaluate memento:', error);
    expect(llmMocks.complete).toHaveBeenCalledTimes(1);
  });

  it('observes no invented usage when rejection precedes provider usage and swallows observer rejection', async () => {
    const error = new Error('provider failure');
    llmMocks.complete.mockRejectedValue(error);
    const onFailureUsage = vi.fn().mockRejectedValue(new Error('observer failure'));
    expect(await run(onFailureUsage)).toBeNull();
    expect(onFailureUsage.mock.calls[0][0].completionInfo).toEqual({});
    expect(logger.warn).toHaveBeenLastCalledWith('Failed to evaluate memento:', error);
    expect(llmMocks.complete).toHaveBeenCalledTimes(1);
  });

  it.each(['invalid JSON', '{"isPersonal":false}', '{"isPersonal":true,"mementos":[]}'])(
    'leaves success observation unchanged for %s',
    async text => {
      const finalInfo = {};
      llmMocks.complete.mockImplementation(async (_model, _messages, _options, cb) => {
        await cb([], { inputTokens: 100 });
        await cb([text], finalInfo);
      });
      const onUsage = vi.fn().mockRejectedValue(new Error('success observer failure'));
      const onFailureUsage = vi.fn();
      expect(await run(onFailureUsage, onUsage)).toBeNull();
      expect(onFailureUsage).not.toHaveBeenCalled();
      expect(onUsage).toHaveBeenCalledTimes(1);
      expect(onUsage.mock.calls[0][0].completionInfo).toBe(finalInfo);
      expect(onUsage.mock.calls[0][0].modelInfo).toBe(modelInfo);
    }
  );

  it.each([
    new LlmTimeoutError('stream_idle', 30000, 'private timeout', {
      usage: {
        inputTokens: 40,
        cacheReadInputTokens: 10,
        cacheCreationInputTokens: 5,
      },
    }),
    new SafetyRefusalError('test-model', {
      inputTokens: 40,
      cacheReadInputTokens: 10,
      cacheCreationInputTokens: 5,
      outputTokens: 2,
    }),
  ])('observes reported typed error usage without doubling callback counts', async error => {
    llmMocks.complete.mockImplementation(async (_model, _messages, _options, cb) => {
      await cb([], { inputTokens: 20, outputTokens: 1 });
      throw error;
    });
    const onFailureUsage = vi.fn();
    expect(await run(onFailureUsage)).toBeNull();
    expect(onFailureUsage).toHaveBeenCalledTimes(1);
    expect(onFailureUsage.mock.calls[0][0]).toMatchObject({
      status: error instanceof LlmTimeoutError ? 'timeout' : 'refusal',
      completionInfo: {
        inputTokens: 40,
        cacheReadInputTokens: 10,
        cacheCreationInputTokens: 5,
        outputTokens: error instanceof LlmTimeoutError ? 1 : 2,
      },
    });
  });

  it('does not invent output from a typed timeout with no completed output', async () => {
    llmMocks.complete.mockRejectedValue(
      new LlmTimeoutError('stream_idle', 30000, 'timeout', {
        usage: { inputTokens: 40, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
      })
    );
    const onFailureUsage = vi.fn();
    await run(onFailureUsage);
    expect(onFailureUsage.mock.calls[0][0].completionInfo).not.toHaveProperty('outputTokens');
  });

  it('isolates snapshot preparation and malformed capture from successful completion', async () => {
    const clone = vi.spyOn(globalThis, 'structuredClone').mockImplementationOnce(() => {
      throw new Error('clone');
    });
    const finalInfo = { inputTokens: 100, turnUsage: [() => undefined] };
    llmMocks.complete.mockImplementation(async (_model, _messages, _options, cb) => {
      await cb(['{"isPersonal":false}'], finalInfo);
    });
    const onUsage = vi.fn();
    const onFailureUsage = vi.fn();
    expect(await run(onFailureUsage, onUsage)).toBeNull();
    expect(onFailureUsage).not.toHaveBeenCalled();
    expect(onUsage.mock.calls[0][0].completionInfo).toBe(finalInfo);
    expect(Object.isFrozen(finalInfo)).toBe(false);
    clone.mockRestore();
  });

  it('freezes an independent pre-dispatch pricing snapshot without freezing the success model', async () => {
    const pricedModel = { ...modelInfo, pricing: { 1000: { input: 1, output: 2 } } };
    vi.mocked(getAvailableModels).mockResolvedValueOnce([pricedModel] as never);
    llmMocks.complete.mockImplementation(async () => {
      pricedModel.pricing[1000].input = 99;
      throw new Error('provider failure');
    });
    const onFailureUsage = vi.fn();
    await run(onFailureUsage);
    const snapshot = onFailureUsage.mock.calls[0][0].modelInfo;
    expect(snapshot.pricing[1000].input).toBe(1);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.pricing[1000])).toBe(true);
    expect(Object.isFrozen(pricedModel)).toBe(false);
    expect(Object.isFrozen(pricedModel.pricing[1000])).toBe(false);
  });

  it('merges native observations with bounded deduplication across sparse receipts', async () => {
    const attempt = {
      attemptId: 'internal-attempt',
      api: 'responses',
      endpoint: 'native_openai',
      capturedAt: '2026-01-01T00:00:00.000Z',
      terminalStatus: 'pending',
      contractStatus: 'unsupported',
      inclusiveInput: { provenance: 'not_reported' },
      output: { provenance: 'not_reported' },
      cachedReads: { provenance: 'not_reported' },
      cacheWrites: { provenance: 'not_reported' },
      writes30m: { provenance: 'not_reported' },
      writes12h: { provenance: 'not_reported' },
      partitionStatus: 'unknown',
      issues: [],
      rateBinding: { status: 'unresolved', reason: 'no_context' },
    };
    const observations = {
      version: 1,
      coverage: 'app_visible_attempts',
      truncated: false,
      invalidCapture: false,
      attempts: [attempt],
    };
    llmMocks.complete.mockImplementation(async (_model, _messages, _options, cb) => {
      await cb([], { inputTokens: 100, openAiUsageObservations: observations });
      await cb([], {
        openAiUsageObservations: { ...observations, attempts: [{ ...attempt, terminalStatus: 'failed' }] },
      });
      await cb([], {});
      throw new Error('provider failure');
    });
    const onFailureUsage = vi.fn();
    await run(onFailureUsage);
    const info = onFailureUsage.mock.calls[0][0].completionInfo;
    expect(info.inputTokens).toBe(100);
    expect(info.openAiUsageObservations.attempts).toHaveLength(1);
    expect(info.openAiUsageObservations.attempts[0].terminalStatus).toBe('failed');
    expect(Object.isFrozen(info.openAiUsageObservations.attempts)).toBe(true);
    expect(Object.isFrozen(observations)).toBe(false);
    expect(Object.isFrozen(attempt)).toBe(false);
  });

  it('does not observe backend setup failure', async () => {
    vi.mocked(getLlmByModel).mockReturnValueOnce(null as never);
    const onFailureUsage = vi.fn();
    expect(await run(onFailureUsage)).toBeNull();
    expect(onFailureUsage).not.toHaveBeenCalled();
    expect(llmMocks.complete).not.toHaveBeenCalled();
  });

  it('does not observe unavailable models', async () => {
    const onFailureUsage = vi.fn();
    expect(
      await new MementoEvaluationService(logger as never).evaluate({
        apiKeyTable: {} as never,
        model: 'unavailable' as never,
        prompt: 'private prompt',
        onFailureUsage,
      })
    ).toBeNull();
    expect(onFailureUsage).not.toHaveBeenCalled();
    expect(llmMocks.complete).not.toHaveBeenCalled();
  });
});
