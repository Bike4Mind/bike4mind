import type { StatusVendorDoc } from '@bike4mind/common/status';

export type VendorParserId = 'statuspage-v2' | 'slack-v2' | 'google-cloud-incidents' | 'none';
export type VendorKind = 'provider' | 'integration' | 'payments';

export interface VendorCatalogEntry {
  key: string;
  kind: VendorKind;
  displayName: string;
  publicSlug: string;
  /** Absent when we do not know a public status page; the row is then manual with no vendor link. */
  statusPageUrl?: string;
  feedUrl: string | null;
  parser: VendorParserId;
  publicNaming: boolean;
  /** Product titles that scope a google-cloud-incidents feed. */
  feedProducts?: readonly string[];
}

export const VENDOR_CATALOG: readonly VendorCatalogEntry[] = [
  {
    key: 'openai',
    kind: 'provider',
    displayName: 'OpenAI',
    publicSlug: 'openai',
    statusPageUrl: 'https://status.openai.com',
    feedUrl: 'https://status.openai.com/api/v2/summary.json',
    parser: 'statuspage-v2',
    publicNaming: true,
  },
  {
    key: 'anthropic',
    kind: 'provider',
    displayName: 'Anthropic',
    publicSlug: 'anthropic',
    statusPageUrl: 'https://status.claude.com',
    feedUrl: 'https://status.claude.com/api/v2/summary.json',
    parser: 'statuspage-v2',
    publicNaming: true,
  },
  {
    key: 'bedrock',
    kind: 'provider',
    displayName: 'AWS Bedrock',
    publicSlug: 'aws-bedrock',
    statusPageUrl: 'https://health.aws.amazon.com/health/status',
    feedUrl: null,
    parser: 'none',
    publicNaming: true,
  },
  {
    key: 'gemini',
    kind: 'provider',
    displayName: 'Google',
    publicSlug: 'gemini',
    statusPageUrl: 'https://aistudio.google.com/status',
    feedUrl: null,
    parser: 'none',
    publicNaming: true,
  },
  {
    key: 'xai',
    kind: 'provider',
    displayName: 'xAI',
    publicSlug: 'xai',
    statusPageUrl: 'https://status.x.ai',
    feedUrl: null,
    parser: 'none',
    publicNaming: true,
  },
  {
    key: 'kimi',
    kind: 'provider',
    displayName: 'Moonshot',
    publicSlug: 'moonshot',
    feedUrl: null,
    parser: 'none',
    publicNaming: true,
  },
  {
    key: 'deepseek',
    kind: 'provider',
    displayName: 'DeepSeek',
    publicSlug: 'deepseek',
    statusPageUrl: 'https://status.deepseek.com',
    feedUrl: null,
    parser: 'none',
    publicNaming: true,
  },
  {
    key: 'subq',
    kind: 'provider',
    displayName: 'SubQ',
    publicSlug: 'subq',
    feedUrl: null,
    parser: 'none',
    publicNaming: true,
  },
  {
    key: 'bfl',
    kind: 'provider',
    displayName: 'Black Forest Labs',
    publicSlug: 'black-forest-labs',
    statusPageUrl: 'https://status.bfl.ml',
    feedUrl: null,
    parser: 'none',
    publicNaming: true,
  },
  {
    key: 'github',
    kind: 'integration',
    displayName: 'GitHub',
    publicSlug: 'github',
    statusPageUrl: 'https://www.githubstatus.com',
    feedUrl: 'https://www.githubstatus.com/api/v2/summary.json',
    parser: 'statuspage-v2',
    publicNaming: true,
  },
  {
    key: 'slack',
    kind: 'integration',
    displayName: 'Slack',
    publicSlug: 'slack',
    statusPageUrl: 'https://slack-status.com',
    feedUrl: 'https://slack-status.com/api/v2.0.0/current',
    parser: 'slack-v2',
    publicNaming: true,
  },
  {
    key: 'jira',
    kind: 'integration',
    displayName: 'Jira',
    publicSlug: 'jira',
    statusPageUrl: 'https://jira-software.status.atlassian.com',
    feedUrl: 'https://jira-software.status.atlassian.com/api/v2/summary.json',
    parser: 'statuspage-v2',
    publicNaming: true,
  },
  {
    key: 'confluence',
    kind: 'integration',
    displayName: 'Confluence',
    publicSlug: 'confluence',
    statusPageUrl: 'https://confluence.status.atlassian.com',
    feedUrl: 'https://confluence.status.atlassian.com/api/v2/summary.json',
    parser: 'statuspage-v2',
    publicNaming: true,
  },
  {
    key: 'stripe',
    kind: 'payments',
    displayName: 'Stripe',
    publicSlug: 'stripe',
    statusPageUrl: 'https://status.stripe.com',
    feedUrl: null,
    parser: 'none',
    publicNaming: true,
  },
];

export function findVendor(kind: VendorKind, key: string): VendorCatalogEntry | undefined {
  return VENDOR_CATALOG.find(entry => entry.kind === kind && entry.key === key);
}

export function hasFeed(entry: VendorCatalogEntry): boolean {
  return entry.parser !== 'none' && entry.feedUrl !== null;
}

export function toVendorDoc(entry: VendorCatalogEntry): StatusVendorDoc | null {
  if (!entry.statusPageUrl) return null;
  return {
    key: entry.key,
    displayName: entry.displayName,
    statusPageUrl: entry.statusPageUrl,
    publicNaming: entry.publicNaming,
  };
}
