import { describe, expect, it } from 'vitest';
import { parseLakePageSearch, withoutDigest, withoutSettings, withTab } from './lakePageSearch';

describe('parseLakePageSearch', () => {
  it('keeps a known tab and drops anything else', () => {
    expect(parseLakePageSearch({ tab: 'decisions' })).toEqual({ tab: 'decisions', settings: undefined });
    expect(parseLakePageSearch({ tab: 'new' })).toEqual({ tab: 'new', settings: undefined });
    expect(parseLakePageSearch({ tab: 'knows' })).toEqual({ tab: 'knows', settings: undefined });
    expect(parseLakePageSearch({ tab: 'files' })).toEqual({ tab: undefined, settings: undefined });
    expect(parseLakePageSearch({})).toEqual({ tab: undefined, settings: undefined });
  });

  it('keeps a known settings tab and drops anything else', () => {
    for (const settings of ['settings', 'research', 'spend', 'history', 'access']) {
      expect(parseLakePageSearch({ settings }).settings).toBe(settings);
    }
    expect(parseLakePageSearch({ settings: 'proposals' }).settings).toBeUndefined();
    expect(parseLakePageSearch({ settings: 3 }).settings).toBeUndefined();
    expect(parseLakePageSearch({ tab: 'new', settings: 'research' })).toEqual({ tab: 'new', settings: 'research' });
  });
});

describe('digest param', () => {
  it('keeps only the value on', () => {
    expect(parseLakePageSearch({ digest: 'on' }).digest).toBe('on');
    expect(parseLakePageSearch({ digest: 'off' }).digest).toBeUndefined();
    expect(parseLakePageSearch({ digest: true }).digest).toBeUndefined();
    expect(parseLakePageSearch({}).digest).toBeUndefined();
  });

  it('clearing it keeps the rest of the search', () => {
    expect(withoutDigest({ tab: 'new', settings: 'spend', digest: 'on' })).toEqual({
      tab: 'new',
      settings: 'spend',
      digest: undefined,
    });
  });
});

describe('search updaters', () => {
  it('switching tabs keeps settings', () => {
    expect(withTab({ tab: 'new', settings: 'research' }, 'knows')).toEqual({ tab: 'knows', settings: 'research' });
  });

  it('closing the sheet removes settings and keeps the tab', () => {
    expect(withoutSettings({ tab: 'new', settings: 'research' }).settings).toBeUndefined();
    expect(withoutSettings({ tab: 'new', settings: 'research' }).tab).toBe('new');
  });

  it('closing the sheet removes only settings', () => {
    expect(withoutSettings({ tab: 'knows', settings: 'spend' })).toEqual({ tab: 'knows', settings: undefined });
  });

  it('Review proposals (close, then switch tab, in one tick) lands on Decisions with the sheet closed', () => {
    const afterClose = withoutSettings({ tab: 'new', settings: 'research' });
    const final = withTab(afterClose, 'decisions');
    expect(final).toEqual({ tab: 'decisions', settings: undefined });
  });
});
