import { describe, expect, it, vi } from 'vitest';
import type { ShadowDetectionItem } from '@bike4mind/common';
import type { LatestUserAuditEntry } from '@bike4mind/database';
import { buildFeatureSummary } from '../abuseAssessment/featureSummary';
import { isAbuseSuspension } from '../abuseSuspension';
import { loadCampaignFactCounts, readCampaignAccounts } from './loadCampaignFacts';

const AT = new Date('2026-11-01T12:00:00Z');
const entry = (overrides: Partial<LatestUserAuditEntry> = {}): LatestUserAuditEntry => ({
  action: 'user.suspended',
  reason: null,
  actorKind: 'user',
  occurredAt: AT,
  ...overrides,
});
const row = (userId: string, email: string | null, suspended = false) => ({
  userId,
  email,
  username: `drift${userId}`,
  suspension: suspended ? { category: null } : null,
});
const deps = (held: string[] = [], latest: [string, LatestUserAuditEntry][] = []) => ({
  findAdminBlockedDomains: vi.fn(async (): Promise<ReadonlySet<string>> => new Set(held)),
  latestSuspensions: vi.fn(async (): Promise<ReadonlyMap<string, LatestUserAuditEntry>> => new Map(latest)),
});

describe('isAbuseSuspension', () => {
  it.each([
    ['an abuse category', 'multiple_accounts', undefined, true],
    ['a suspension from a likely-abuse brief', null, entry({ reason: 'Case brief: Likely abuse. 2 accounts.' }), true],
    ['a bulk containment', null, entry({ action: 'user.bulk.contained' }), true],
    ['no recorded reason', null, entry(), false],
    ['no audit entry', null, undefined, false],
    ['another brief', null, entry({ reason: 'Case brief: Needs review. 2 accounts.' }), false],
    ['a non-abuse category', 'terms_violation', entry({ reason: 'Asked to close the account' }), false],
    ['a system suspension', null, entry({ action: 'user.bulk.contained', actorKind: 'system' }), false],
  ] as const)('%s', (_, category, latest, expected) => {
    expect(isAbuseSuspension(category, latest)).toBe(expected);
  });
});

describe('readCampaignAccounts', () => {
  const options = { onReadError: vi.fn() };

  it('marks a static disposable domain and a held domain, and never a public mail provider', async () => {
    const fake = deps(['held.example', 'gmail.com']);
    const { accounts } = await readCampaignAccounts(
      [
        row('1', 'a@mailinator.com'),
        row('2', 'b@sub.held.example'),
        row('3', 'c@gmail.com'),
        row('4', 'd@company.example'),
        row('5', null),
      ],
      options,
      fake
    );
    expect([...accounts.values()].map(account => [account.mailDomain, account.throwawayDomain])).toEqual([
      ['mailinator.com', true],
      ['held.example', true],
      [null, false],
      ['company.example', false],
      [null, false],
    ]);
    expect(fake.findAdminBlockedDomains).toHaveBeenCalledExactlyOnceWith([
      'mailinator.com',
      'held.example',
      'company.example',
    ]);
  });

  it('skips both lookups when nothing needs them', async () => {
    const fake = deps();
    await readCampaignAccounts([row('1', 'a@gmail.com')], options, fake);
    expect(fake.findAdminBlockedDomains).not.toHaveBeenCalled();
    expect(fake.latestSuspensions).not.toHaveBeenCalled();
  });

  it('counts only suspensions made before the cutoff, and none whose time is unknown', async () => {
    const abuse = { action: 'user.bulk.contained' };
    const fake = deps(
      [],
      [
        ['before', entry({ ...abuse, occurredAt: new Date(AT.getTime() - 1) })],
        ['after', entry({ ...abuse, occurredAt: AT })],
      ]
    );
    const rows = ['before', 'after'].map(id => row(id, null, true));
    const undated = { ...row('undated', null, true), suspension: { category: 'multiple_accounts' } };
    const { accounts } = await readCampaignAccounts([...rows, undated], { ...options, suspendedBefore: AT }, fake);
    expect([...accounts.values()].filter(account => account.suspendedForAbuse).map(account => account.userId)).toEqual([
      'before',
    ]);
  });
});

describe('loadCampaignFactCounts', () => {
  const rows = [
    row('1', 'secret-a@held.example', true),
    row('2', 'secret-b@held.example'),
    row('3', 'secret-c@held.example'),
  ];

  it('returns counts only: no username, address or domain name', async () => {
    const fake = deps(['held.example'], [['1', entry({ action: 'abuse.bulk.ban' })]]);
    const facts = await loadCampaignFactCounts(
      ['1', '2', '3', 'gone'],
      {},
      { ...fake, loadAccounts: async () => rows }
    );
    expect(facts).toEqual({
      accounts: 4,
      sameUsernamePatternAccounts: 3,
      sameThrowawayDomainAccounts: 3,
      sameNonPublicDomainAccounts: 3,
      suspendedForAbuseAccounts: 1,
    });
  });

  it('puts no username, address or domain name into the assessment input', async () => {
    const fake = deps(['held.example'], [['1', entry({ action: 'abuse.bulk.ban' })]]);
    const campaignFacts = await loadCampaignFactCounts(
      rows.map(({ userId }) => userId),
      {},
      { ...fake, loadAccounts: async () => rows }
    );
    const detection: ShadowDetectionItem = {
      id: 'd1',
      detector: 'signupNetworkBurst',
      policyVersion: 1,
      wouldAction: 'contain',
      summary: 'drift1, secret-a@held.example',
      userIds: rows.map(({ userId }) => userId),
      network: null,
      signals: [],
      windowMinutes: 60,
      group: null,
      payment: null,
      detectedAt: AT,
      verdict: null,
      verdicts: [],
      revision: 0,
    };
    const input = buildFeatureSummary({ detection, accounts: [], group: null, campaignFacts });
    expect(input.campaignFacts).toEqual(campaignFacts);
    expect(JSON.stringify(input)).not.toMatch(/drift|secret|held|example|@/);

    const named = { ...campaignFacts, domain: 'held.example' };
    expect(() => buildFeatureSummary({ detection, accounts: [], group: null, campaignFacts: named })).toThrow();
  });

  it('sends a fact whose read failed as unknown, never as zero', async () => {
    const fake = deps();
    fake.findAdminBlockedDomains.mockRejectedValue(new Error('timeout'));
    fake.latestSuspensions.mockRejectedValue(new Error('timeout'));
    const facts = await loadCampaignFactCounts(['1', '2', '3'], {}, { ...fake, loadAccounts: async () => rows });
    expect(facts).toMatchObject({
      sameThrowawayDomainAccounts: null,
      suspendedForAbuseAccounts: null,
      sameNonPublicDomainAccounts: 3,
    });
  });
});
