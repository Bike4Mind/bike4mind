import { describe, expect, it } from 'vitest';
import { countByCountry, normalizeCountry, signupsByCountry, userCountry } from './countryRollup';

describe('normalizeCountry', () => {
  it.each([
    ['JP', 'JP'],
    [' us ', 'US'],
    ['XX', null],
    ['ZZ', null],
    ['T1', null],
    ['USA', null],
    ['', null],
    [null, null],
    [undefined, null],
    [42, null],
  ])('%p -> %p', (input, expected) => {
    expect(normalizeCountry(input)).toBe(expected);
  });
});

describe('userCountry', () => {
  it('prefers the last sign-in country', () => {
    expect(userCountry('JP', 'US')).toBe('JP');
  });

  it('falls back to the signup country when there is no usable sign-in country', () => {
    expect(userCountry(undefined, 'US')).toBe('US');
    expect(userCountry('XX', 'US')).toBe('US');
  });

  it('is unknown when neither names a country', () => {
    expect(userCountry(null, null)).toBe('unknown');
    expect(userCountry('XX', undefined)).toBe('unknown');
  });
});

describe('countByCountry', () => {
  it('puts every distinct id in exactly one bucket, unresolved ids under unknown', () => {
    const countries = new Map([
      ['a', 'JP'],
      ['b', 'JP'],
      ['c', 'US'],
    ]);
    const counts = countByCountry(['a', 'b', 'c', 'c', 'd'], countries);
    expect(counts).toEqual({ JP: 2, US: 1, unknown: 1 });
    expect(Object.keys(counts)[0]).toBe('JP');
  });
});

describe('signupsByCountry', () => {
  it('splits the cohort by country and verdict', () => {
    const countries = new Map([
      ['a', 'JP'],
      ['b', 'JP'],
      ['c', 'unknown'],
    ]);
    expect(signupsByCountry(['a', 'c'], ['b'], countries)).toEqual({
      JP: { legit: 1, suspected: 1 },
      unknown: { legit: 1, suspected: 0 },
    });
  });
});
