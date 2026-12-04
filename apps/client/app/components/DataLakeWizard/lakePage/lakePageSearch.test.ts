import { describe, expect, it } from 'vitest';
import { parseLakePageSearch } from './lakePageSearch';

describe('parseLakePageSearch', () => {
  it('keeps a known tab and drops anything else', () => {
    expect(parseLakePageSearch({ tab: 'decisions' })).toEqual({ tab: 'decisions' });
    expect(parseLakePageSearch({ tab: 'new' })).toEqual({ tab: 'new' });
    expect(parseLakePageSearch({ tab: 'knows' })).toEqual({ tab: 'knows' });
    expect(parseLakePageSearch({ tab: 'files' })).toEqual({ tab: undefined });
    expect(parseLakePageSearch({})).toEqual({ tab: undefined });
  });
});
