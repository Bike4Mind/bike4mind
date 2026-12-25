// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { resolveEnabledComposioIntegrations } from './composioConfig';

const ids = (stored: unknown) => resolveEnabledComposioIntegrations(stored).map(i => i.id);

describe('resolveEnabledComposioIntegrations', () => {
  it('enables nothing by default', () => {
    expect(ids([])).toEqual([]);
    expect(ids(undefined)).toEqual([]);
  });

  it('enables only the selected catalog apps', () => {
    expect(ids(['gmail'])).toEqual(['gmail']);
    expect(ids([' asana ', 'hubspot'])).toEqual(['hubspot', 'asana']);
  });

  it('ignores ids outside the catalog and malformed values', () => {
    expect(ids(['github', 'notion'])).toEqual([]);
    expect(ids(['gmail', 7, null, 'github'])).toEqual(['gmail']);
    expect(ids('gmail')).toEqual([]);
    expect(ids({ gmail: true })).toEqual([]);
  });
});
