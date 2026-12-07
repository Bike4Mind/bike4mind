import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import type { ModelInfo } from '@bike4mind/common';
import { OPUS_55_CATALOG, SONNET_55_CATALOG } from '@client/app/utils/__fixtures__/claudeCatalogModels';

const { state } = vi.hoisted(() => ({
  state: {
    model: '',
    max_tokens: 128_000,
    thinking: { enabled: false, budget_tokens: 16_000 } as { enabled?: boolean; budget_tokens?: number },
    draft: '',
    models: undefined as ModelInfo[] | undefined,
  },
}));

vi.mock('@client/app/contexts/LLMContext', () => ({
  useLLM: (selector: (s: typeof state) => unknown) => selector(state),
}));
vi.mock('@client/app/hooks/data/useModelInfo', () => ({ useModelInfo: () => ({ data: state.models }) }));
vi.mock('@client/app/hooks/useChatInput', () => ({
  useChatInput: (selector: (s: { chatInputValue: string }) => unknown) => selector({ chatInputValue: state.draft }),
}));

import { useSelectedModelCreditEstimate } from './useSelectedModelCreditEstimate';
import {
  estimateAnswerCount,
  estimateNextInputTokens,
  findAffordableModelOffer,
  typicalAnswerCredits,
} from '@client/app/utils/creditEstimate';

// What the composer banner quotes for the selected model with these inputs (SessionBottom's props).
const bannerHold = (selected: ModelInfo, credits: number) =>
  findAffordableModelOffer(
    [OPUS_55_CATALOG, SONNET_55_CATALOG],
    selected.id,
    credits,
    estimateNextInputTokens(undefined, state.draft, selected.id),
    state.max_tokens,
    state.thinking
  )?.current.creditsPerAnswer;

describe('useSelectedModelCreditEstimate', () => {
  beforeEach(() => {
    state.model = OPUS_55_CATALOG.id;
    state.max_tokens = 128_000;
    state.thinking = { enabled: false, budget_tokens: 16_000 };
    state.draft = '';
    state.models = [OPUS_55_CATALOG, SONNET_55_CATALOG];
  });

  it('gives the hold and typical answer of the selected model on the first screen', () => {
    const { result } = renderHook(() => useSelectedModelCreditEstimate());

    expect(result.current).toEqual({
      admissionCredits: 1_371,
      answer: { modelName: 'Claude Opus 5.5', creditsPerAnswer: typicalAnswerCredits(OPUS_55_CATALOG) },
    });
  });

  it('prices the hold the composer banner quotes, draft included', () => {
    state.draft = 'x'.repeat(20_000);
    const { result } = renderHook(() => useSelectedModelCreditEstimate());

    expect(result.current?.admissionCredits).toBeGreaterThan(1_371);
    expect(result.current?.admissionCredits).toBe(bannerHold(OPUS_55_CATALOG, 1_000));
  });

  it('prices an empty draft when told to ignore it', () => {
    state.draft = 'x'.repeat(20_000);
    const { result } = renderHook(() => useSelectedModelCreditEstimate({ ignoreDraft: true }));

    expect(result.current?.admissionCredits).toBe(1_371);
  });

  it('leaves a fresh 1,000-credit balance with a few answers on Sonnet and none on Opus', () => {
    const answersOn = (model: ModelInfo) => {
      state.model = model.id;
      const { result } = renderHook(() => useSelectedModelCreditEstimate({ ignoreDraft: true }));
      const estimate = result.current;
      return estimateAnswerCount(1_000, estimate!.answer!.creditsPerAnswer, estimate!.admissionCredits ?? 0);
    };

    expect(answersOn(OPUS_55_CATALOG)).toBe(0);
    expect(answersOn(SONNET_55_CATALOG)).toBe(6);
  });

  it('follows the selected model and its max_tokens', () => {
    state.model = SONNET_55_CATALOG.id;
    const { result, rerender } = renderHook(() => useSelectedModelCreditEstimate());
    expect(result.current?.admissionCredits).toBe(686);

    state.max_tokens = 8_192;
    rerender();
    expect(result.current?.admissionCredits).toBeLessThan(686);
  });

  it('is null until the selected model is in the catalog', () => {
    state.models = undefined;
    const { result, rerender } = renderHook(() => useSelectedModelCreditEstimate());
    expect(result.current).toBeNull();

    state.models = [SONNET_55_CATALOG];
    rerender();
    expect(result.current).toBeNull();
  });
});
