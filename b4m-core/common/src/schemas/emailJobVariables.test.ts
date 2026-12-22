import { describe, it, expect } from 'vitest';
import {
  emailComputedVariablesSchema,
  emailJobVariablesSchema,
  findEmailVariableKeyConflicts,
} from './emailJobVariables';

describe('emailJobVariablesSchema', () => {
  it('accepts plain keys and an empty object', () => {
    expect(emailJobVariablesSchema.safeParse({ promoCode: 'SAVE10', a_1: '' }).success).toBe(true);
    expect(emailJobVariablesSchema.safeParse({}).success).toBe(true);
  });

  it.each(['', 'a.b', '(x)', '1abc', 'has space', 'a'.repeat(65)])('rejects the key %j', key => {
    expect(emailJobVariablesSchema.safeParse({ [key]: 'v' }).success).toBe(false);
  });

  it.each([
    'userName',
    'userEmail',
    'appName',
    'date',
    'unsubscribeUrl',
    'preferencesUrl',
    'bonusEndsAt',
    'bonusClaimBy',
    'webVersionUrl',
  ])('rejects the reserved key %j', key => {
    expect(emailJobVariablesSchema.safeParse({ [key]: 'v' }).success).toBe(false);
    expect(emailComputedVariablesSchema.safeParse([{ key, kind: 'offerEndsAt', offsetHours: 1 }]).success).toBe(false);
  });

  it('rejects non-object bodies, non-string values and oversized values', () => {
    expect(emailJobVariablesSchema.safeParse([]).success).toBe(false);
    expect(emailJobVariablesSchema.safeParse('x').success).toBe(false);
    expect(emailJobVariablesSchema.safeParse({ a: 1 }).success).toBe(false);
    expect(emailJobVariablesSchema.safeParse({ a: 'x'.repeat(10001) }).success).toBe(false);
  });
});

describe('emailComputedVariablesSchema', () => {
  const rule = { key: 'offerEndsAt', kind: 'offerEndsAt', offsetHours: 48 };

  it('accepts an offerEndsAt rule and an empty list', () => {
    expect(emailComputedVariablesSchema.safeParse([rule]).success).toBe(true);
    expect(emailComputedVariablesSchema.safeParse([]).success).toBe(true);
  });

  it.each([0, -1, 1.5, 8761])('rejects offsetHours %j', offsetHours => {
    expect(emailComputedVariablesSchema.safeParse([{ ...rule, offsetHours }]).success).toBe(false);
  });

  it('rejects an unknown kind, a bad key and a duplicate key', () => {
    expect(emailComputedVariablesSchema.safeParse([{ ...rule, kind: 'other' }]).success).toBe(false);
    expect(emailComputedVariablesSchema.safeParse([{ ...rule, key: 'a.b' }]).success).toBe(false);
    expect(emailComputedVariablesSchema.safeParse([rule, { ...rule, offsetHours: 1 }]).success).toBe(false);
  });
});

describe('findEmailVariableKeyConflicts', () => {
  it('names keys set both as a value and as a computed rule', () => {
    const rules = [{ key: 'ends', kind: 'offerEndsAt' as const, offsetHours: 1 }];
    expect(findEmailVariableKeyConflicts({ ends: 'x', other: 'y' }, rules)).toEqual(['ends']);
    expect(findEmailVariableKeyConflicts({ other: 'y' }, rules)).toEqual([]);
    expect(findEmailVariableKeyConflicts(undefined, rules)).toEqual([]);
  });
});
