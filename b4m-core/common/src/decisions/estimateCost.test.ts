import { describe, expect, it } from 'vitest';
import { DECISION_MODEL_CATALOG } from './catalog';
import { decisionCostUsd, maxDecisionCostUsd } from './estimateCost';

const snap = DECISION_MODEL_CATALOG['subq-snap-1.3'];
const jev = DECISION_MODEL_CATALOG['jev-1.13.0'];

describe('decisionCostUsd', () => {
  it('bills every input token at the input rate when the model has no image rate', () => {
    expect(decisionCostUsd(jev, { inputTokens: 1_000_000, outputTokens: 0, imageInputTokens: 500 })).toBeCloseTo(
      0.042,
      12
    );
  });

  it('bills the image share at the image rate and the rest at the text rate', () => {
    // docs.subq.ai example: 512 input tokens, 258 of them image.
    expect(decisionCostUsd(snap, { inputTokens: 512, outputTokens: 0, imageInputTokens: 258 })).toBeCloseTo(
      (254 * 0.02 + 258 * 0.04) / 1e6,
      15
    );
  });

  it('bills all input at the text rate when the vendor reports no image share', () => {
    expect(decisionCostUsd(snap, { inputTokens: 1_000_000, outputTokens: 0 })).toBeCloseTo(0.02, 12);
  });

  it('clamps an image share larger than the input instead of crediting the caller', () => {
    expect(decisionCostUsd(snap, { inputTokens: 100, outputTokens: 0, imageInputTokens: 900 })).toBeCloseTo(
      (100 * 0.04) / 1e6,
      15
    );
    expect(decisionCostUsd(snap, { inputTokens: 100, outputTokens: 0, imageInputTokens: -5 })).toBeCloseTo(
      (100 * 0.02) / 1e6,
      15
    );
  });
});

describe('maxDecisionCostUsd', () => {
  it('holds the whole window at the dearer image rate when images cost more', () => {
    expect(maxDecisionCostUsd(snap)).toBeCloseTo((393_216 * 0.04) / 1e6, 15);
  });

  it('is unchanged for a model with no image rate', () => {
    expect(maxDecisionCostUsd(jev)).toBeCloseTo((32_000 * 0.042) / 1e6, 15);
  });

  it('is never below the cost of any reported usage within the window', () => {
    for (const imageInputTokens of [0, 1, 200_000, 393_216]) {
      const cost = decisionCostUsd(snap, { inputTokens: 393_216, outputTokens: 0, imageInputTokens });
      expect(cost).toBeLessThanOrEqual(maxDecisionCostUsd(snap));
    }
  });
});
