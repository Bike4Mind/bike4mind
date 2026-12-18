import { describe, expect, it } from 'vitest';
import {
  FEATURE_OPERATION_FEATURES,
  FEATURE_REGISTRY,
  canonicalFeatureId,
  featureIdsFor,
  questFeatureOutcome,
} from './featureOperations';

describe('feature operation registry', () => {
  it('labels and defines every canonical feature and resolves only registered ids', () => {
    for (const feature of FEATURE_OPERATION_FEATURES) {
      expect(FEATURE_REGISTRY[feature].label).not.toBe('');
      expect(canonicalFeatureId(feature)).toBe(feature);
      expect(featureIdsFor(feature)[0]).toBe(feature);
    }
    expect(canonicalFeatureId('tool')).toBeUndefined();
  });

  it('gives every alias exactly one canonical owner', () => {
    const aliases = FEATURE_OPERATION_FEATURES.flatMap(feature => FEATURE_REGISTRY[feature].aliases);
    expect(new Set(aliases).size).toBe(aliases.length);
    for (const alias of aliases) expect(FEATURE_OPERATION_FEATURES).not.toContain(alias);
  });

  it('maps a settled quest to an outcome and leaves a running one unresolved', () => {
    expect(questFeatureOutcome({ status: 'running' })).toBeUndefined();
    expect(questFeatureOutcome({})).toBeUndefined();
    expect(questFeatureOutcome({ status: 'done', type: 'message' })).toEqual({ outcome: 'succeeded' });
    expect(questFeatureOutcome({ status: 'stopped' })).toEqual({ outcome: 'stopped' });
    expect(questFeatureOutcome({ status: 'done', type: 'error', errorCode: 'content_blocked' })).toEqual({
      outcome: 'failed',
      reason: 'content_blocked',
    });
    expect(questFeatureOutcome({ status: 'stopped', type: 'error' })).toEqual({ outcome: 'failed', reason: 'error' });
  });
});
