import { PUBLIC_SLUG_PATTERN } from '@bike4mind/common/status';
import { describe, expect, it } from 'vitest';
import { VENDOR_CATALOG, findVendor, hasFeed, toVendorDoc } from './vendorCatalog';

describe('vendor catalog', () => {
  it('has unique keys per kind and unique public slugs', () => {
    const keys = VENDOR_CATALOG.map(entry => `${entry.kind}:${entry.key}`);
    const slugs = VENDOR_CATALOG.map(entry => entry.publicSlug);
    expect(new Set(keys).size).toBe(keys.length);
    expect(new Set(slugs).size).toBe(slugs.length);
  });

  it.each(VENDOR_CATALOG.map(entry => [entry.key, entry] as const))('%s is well formed', (_key, entry) => {
    expect(entry.publicSlug).toMatch(PUBLIC_SLUG_PATTERN);
    if (entry.statusPageUrl) expect(entry.statusPageUrl).toMatch(/^https:\/\//);
    expect(entry.publicNaming).toBe(true);
    if (entry.parser === 'none') expect(entry.feedUrl).toBeNull();
    else expect(entry.feedUrl).toMatch(/^https:\/\//);
  });

  it('never names the cloud provider as infrastructure', () => {
    expect(
      VENDOR_CATALOG.filter(entry => /aws|amazon/i.test(entry.displayName)).map(entry => entry.displayName)
    ).toEqual(['AWS Bedrock']);
    expect(findVendor('provider', 'bedrock')?.kind).toBe('provider');
  });

  it('uses the product status pages for Jira and Confluence', () => {
    expect(findVendor('integration', 'jira')).toMatchObject({
      statusPageUrl: 'https://jira-software.status.atlassian.com',
      feedUrl: 'https://jira-software.status.atlassian.com/api/v2/summary.json',
    });
    expect(findVendor('integration', 'confluence')).toMatchObject({
      statusPageUrl: 'https://confluence.status.atlassian.com',
      feedUrl: 'https://confluence.status.atlassian.com/api/v2/summary.json',
    });
  });

  it('carries Kimi under the name the model picker shows, with no status page', () => {
    const kimi = findVendor('provider', 'kimi');
    expect(kimi).toMatchObject({ displayName: 'Moonshot', parser: 'none' });
    expect(kimi?.statusPageUrl).toBeUndefined();
    expect(kimi && toVendorDoc(kimi)).toBeNull();
  });

  it('finds entries by kind and key', () => {
    expect(findVendor('integration', 'slack')?.parser).toBe('slack-v2');
    expect(findVendor('provider', 'slack')).toBeUndefined();
    expect(findVendor('payments', 'stripe')).toBeDefined();
  });

  it('reports feed support and the stored vendor shape', () => {
    const openai = findVendor('provider', 'openai');
    const stripe = findVendor('payments', 'stripe');
    expect(openai && hasFeed(openai)).toBe(true);
    expect(stripe && hasFeed(stripe)).toBe(false);
    expect(openai && toVendorDoc(openai)).toEqual({
      key: 'openai',
      displayName: 'OpenAI',
      statusPageUrl: 'https://status.openai.com',
      publicNaming: true,
    });
  });
});
