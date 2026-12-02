import { describe, it, expect } from 'vitest';
import { assertContractLevels, REQUIRED_CONTRACT_LEVEL } from '../contributions';

describe('assertContractLevels', () => {
  it('accepts no packages', () => {
    expect(() => assertContractLevels({})).not.toThrow();
  });

  it('refuses a generated file that predates the levels map', () => {
    expect(() => assertContractLevels(undefined)).toThrow(/re-run pnpm codegen/);
  });

  it('accepts levels at or above the requirement', () => {
    expect(() => assertContractLevels({ '@fixture/a': REQUIRED_CONTRACT_LEVEL, '@fixture/b': 5 })).not.toThrow();
  });

  it('names every package below the requirement', () => {
    expect(() => assertContractLevels({ '@fixture/a': 1, '@fixture/b': 2, '@fixture/c': 3 }, 3)).toThrow(
      /@fixture\/a \(level 1\), @fixture\/b \(level 2\)/
    );
  });
});
