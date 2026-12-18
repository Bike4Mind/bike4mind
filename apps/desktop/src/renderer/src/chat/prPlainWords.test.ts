import { describe, expect, it } from 'vitest';
import { PR_ATTENTIONS } from '@shared/prAttention';
import { prHeadline, prPageUrl } from './prPlainWords';

describe('prHeadline', () => {
  it.each([
    ['conflict', 'Merge conflict', /rebase/],
    ['changesRequested', 'Changes requested', /reviewer/],
    ['ciFailed', 'CI failed', /failing/],
    ['ready', 'Ready to merge', /nothing is blocking/],
  ] as const)('spells out %s', (attention, title, hint) => {
    const headline = prHeadline({ state: 'open', attention });
    expect(headline.title).toBe(title);
    expect(headline.hint).toMatch(hint);
  });

  it('has words for every attention prAttention can return', () => {
    for (const attention of PR_ATTENTIONS) expect(prHeadline({ state: 'open', attention }).title).not.toBe('Open');
  });

  it('falls back to the lifecycle state when nothing is waiting', () => {
    expect(prHeadline({ state: 'open' }).title).toBe('Open');
    expect(prHeadline({ state: 'closed' }).hint).toBe('Closed without merging.');
    expect(prHeadline({ state: 'merged', attention: 'conflict' }).title).toBe('Merged');
  });
});

describe('prPageUrl', () => {
  it('builds the GitHub page from owner/repo', () => {
    expect(prPageUrl('acme/app', 7)).toBe('https://github.com/acme/app/pull/7');
  });
  it('refuses a missing or malformed repo', () => {
    expect(prPageUrl(undefined, 7)).toBeUndefined();
    expect(prPageUrl('acme/app/../x', 7)).toBeUndefined();
  });
});
