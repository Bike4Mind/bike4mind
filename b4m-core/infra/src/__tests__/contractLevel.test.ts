import { describe, it, expect } from 'vitest';
import { assertContractLevels, REQUIRED_CONTRACT_LEVEL } from '../contributions';

describe('assertContractLevels', () => {
  it('accepts no packages', () => {
    expect(() => assertContractLevels([])).not.toThrow();
  });

  it('refuses a generated file that predates the levels map', () => {
    expect(() => assertContractLevels(undefined)).toThrow(/re-run pnpm codegen/);
  });

  it('accepts levels at or above the requirement', () => {
    expect(() => assertContractLevels([REQUIRED_CONTRACT_LEVEL, 5])).not.toThrow();
  });

  it('counts every level below the requirement', () => {
    expect(() => assertContractLevels([1, 2, 3], 3)).toThrow(/2 contributed package\(s\) at level\(s\) 1, 2 predate/);
  });
});
