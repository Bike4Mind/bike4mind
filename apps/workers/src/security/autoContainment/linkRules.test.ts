import { describe, expect, it } from 'vitest';
import type { AccountCampaignGroup, LinkRuleFacts } from '@bike4mind/common';
import {
  campaignFactFor,
  decideLinkRules,
  evaluateLinkRules,
  MAX_CAMPAIGN_GROUP_AGE_MS,
  MIN_CAMPAIGN_AXES,
  MIN_CAMPAIGN_DIRECT_MEMBERS,
  MIN_DOMAIN_CLUSTER_ACCOUNTS,
  MIN_DOMAIN_CLUSTER_SPENDERS,
} from './linkRules';

const quiet = (over: Partial<LinkRuleFacts> = {}): LinkRuleFacts => ({
  userId: 'u1',
  paying: false,
  partnerDomain: false,
  creditsSpent: 0,
  ownedDomainCluster: null,
  adminHeldDomain: null,
  bannedSameDevice: 0,
  spendKnown: true,
  campaign: null,
  ...over,
});
const cluster = (accounts: number, spenders: number) => ({ domain: 'example.com', accounts, spenders });

describe('evaluateLinkRules', () => {
  const deciding = (facts: LinkRuleFacts) => evaluateLinkRules(facts)[0] ?? null;

  it('fires nothing on an account with no linking facts', () => {
    expect(deciding(quiet())).toBeNull();
    expect(deciding(quiet({ bannedSameDevice: null, creditsSpent: 500 }))).toBeNull();
  });

  describe('sharedOwnedDomain', () => {
    it('fires at the account and spender thresholds, and not one below either', () => {
      expect(MIN_DOMAIN_CLUSTER_ACCOUNTS).toBe(3);
      expect(MIN_DOMAIN_CLUSTER_SPENDERS).toBe(2);
      expect(deciding(quiet({ creditsSpent: 10, ownedDomainCluster: cluster(3, 2) }))).toEqual({
        rule: 'sharedOwnedDomain',
        tier: 'limit',
        why: '3 accounts on example.com, 2 spent credits',
      });
      expect(deciding(quiet({ creditsSpent: 10, ownedDomainCluster: cluster(2, 2) }))).toBeNull();
      expect(deciding(quiet({ creditsSpent: 10, ownedDomainCluster: cluster(3, 1) }))).toBeNull();
    });

    it('holds the grant, never limits, an account in the cluster that has not spent', () => {
      expect(deciding(quiet({ creditsSpent: 0, ownedDomainCluster: cluster(4, 2) }))).toMatchObject({
        rule: 'sharedOwnedDomain',
        tier: 'holdGrant',
      });
    });
  });

  describe('campaignMember', () => {
    it('holds the grant of an unspent direct member linked on every axis, and limits one that spent', () => {
      expect(MIN_CAMPAIGN_DIRECT_MEMBERS).toBe(3);
      expect(MIN_CAMPAIGN_AXES).toBe(3);
      expect(deciding(quiet({ campaign: { directMembers: 3, axes: 3 } }))).toEqual({
        rule: 'campaignMember',
        tier: 'holdGrant',
        why: 'direct member of a 3-account campaign linked on 3 independent axes, no spend yet',
      });
      expect(deciding(quiet({ creditsSpent: 5, campaign: { directMembers: 4, axes: 3 } }))).toMatchObject({
        rule: 'campaignMember',
        tier: 'limit',
      });
    });

    it('does not fire below either threshold, with no campaign, or on a paying or partner-domain account', () => {
      expect(deciding(quiet({ campaign: { directMembers: 5, axes: 2 } }))).toBeNull();
      expect(deciding(quiet({ campaign: { directMembers: 2, axes: 3 } }))).toBeNull();
      expect(deciding(quiet({ campaign: null }))).toBeNull();
      expect(deciding(quiet({ spendKnown: false, campaign: { directMembers: 3, axes: 3 } }))).toBeNull();
      expect(deciding(quiet({ paying: true, campaign: { directMembers: 3, axes: 3 } }))).toBeNull();
      expect(deciding(quiet({ partnerDomain: true, campaign: { directMembers: 3, axes: 3 } }))).toBeNull();
    });
  });

  describe('heldSignupDomain', () => {
    it('holds the grant on an admin-held domain without any spend', () => {
      expect(deciding(quiet({ adminHeldDomain: 'held.example' }))).toEqual({
        rule: 'heldSignupDomain',
        tier: 'holdGrant',
        why: 'signup domain held.example blocked by an admin',
      });
    });
  });

  describe('bannedSameDevice', () => {
    it('limits an account that spent on a banned account device', () => {
      expect(deciding(quiet({ bannedSameDevice: 1, creditsSpent: 5 }))).toEqual({
        rule: 'bannedSameDevice',
        tier: 'limit',
        why: 'same device as 1 banned account(s), spent credits',
      });
    });

    it('holds the signup grant of an account with no spend yet on a banned account device', () => {
      expect(deciding(quiet({ bannedSameDevice: 3, creditsSpent: 0 }))).toEqual({
        rule: 'bannedSameDevice',
        tier: 'holdGrant',
        why: 'same device as 3 banned account(s), no spend yet',
      });
    });

    it('does not fire with the device unknown or unlinked', () => {
      expect(deciding(quiet({ bannedSameDevice: null, creditsSpent: 5 }))).toBeNull();
      expect(deciding(quiet({ bannedSameDevice: 0, creditsSpent: 5 }))).toBeNull();
    });
  });

  it.each([
    ['paying', { paying: true }],
    ['partner domain', { partnerDomain: true }],
  ])('never touches a %s account, whatever fires', (_label, over) => {
    expect(
      deciding(
        quiet({
          ...over,
          creditsSpent: 100,
          bannedSameDevice: 2,
          ownedDomainCluster: cluster(5, 5),
          adminHeldDomain: 'held.example',
        })
      )
    ).toBeNull();
  });

  it('prefers limit over holdGrant, then bannedSameDevice, sharedOwnedDomain, heldSignupDomain', () => {
    const all = quiet({
      creditsSpent: 100,
      bannedSameDevice: 1,
      ownedDomainCluster: cluster(3, 2),
      adminHeldDomain: 'held.example',
    });
    expect(deciding(all)).toMatchObject({ rule: 'bannedSameDevice', tier: 'limit' });
    expect(deciding({ ...all, bannedSameDevice: 0 })).toMatchObject({
      rule: 'sharedOwnedDomain',
      tier: 'limit',
    });
    // Unspent: both are holdGrant, so precedence order decides.
    expect(deciding({ ...all, creditsSpent: 0 })).toMatchObject({
      rule: 'bannedSameDevice',
      tier: 'holdGrant',
    });
    expect(deciding({ ...all, creditsSpent: 0, bannedSameDevice: 0 })).toMatchObject({
      rule: 'sharedOwnedDomain',
      tier: 'holdGrant',
    });
    expect(deciding({ ...all, creditsSpent: 0, bannedSameDevice: 0, ownedDomainCluster: null })).toMatchObject({
      rule: 'heldSignupDomain',
    });
  });

  it('returns every rule that fires, not only the deciding one', () => {
    const both = quiet({ creditsSpent: 0, ownedDomainCluster: cluster(3, 2), adminHeldDomain: 'held.example' });
    expect(evaluateLinkRules(both).map(hit => hit.rule)).toEqual(['sharedOwnedDomain', 'heldSignupDomain']);
  });
});

describe('decideLinkRules', () => {
  it('is null when no account fires', () => {
    expect(decideLinkRules([])).toBeNull();
    expect(decideLinkRules([quiet(), quiet({ userId: 'u2' })])).toBeNull();
  });

  it('acts on fired accounts only, at holdGrant when none needs limit', () => {
    expect(decideLinkRules([quiet({ adminHeldDomain: 'held.example' }), quiet({ userId: 'u2' })])).toEqual({
      tier: 'holdGrant',
      userIds: ['u1'],
      rules: ['heldSignupDomain'],
      reason: 'signup domain held.example blocked by an admin',
    });
  });

  it('limits only the accounts that earned limit, never one whose own rules reached holdGrant', () => {
    const decided = decideLinkRules([
      quiet({ adminHeldDomain: 'held.example' }),
      quiet({ userId: 'u2', creditsSpent: 3, bannedSameDevice: 1 }),
      quiet({ userId: 'u3', paying: true, creditsSpent: 3, bannedSameDevice: 1 }),
    ]);
    expect(decided).toMatchObject({ tier: 'limit', userIds: ['u2'], rules: ['bannedSameDevice'] });
  });

  it('records every rule that fired for the acted accounts, in precedence order', () => {
    const decided = decideLinkRules([quiet({ creditsSpent: 3, bannedSameDevice: 1, adminHeldDomain: 'held.example' })]);
    expect(decided).toMatchObject({ tier: 'limit', userIds: ['u1'], rules: ['bannedSameDevice', 'heldSignupDomain'] });
  });
});

describe('campaignFactFor', () => {
  const now = new Date('2026-11-05T10:00:00Z');
  const member = (userId: string, membership: 'direct' | 'transitive') => ({
    userId,
    membership,
    linkCount: 2,
    signedUpAt: new Date(0),
  });
  const evidence = (axis: 'affiliation' | 'client' | 'behavior', userIds: string[]) => ({
    relationship: 'fingerprint' as const,
    axis,
    value: null,
    label: axis,
    population: userIds.length,
    userIds,
  });
  const group = {
    members: [member('u1', 'direct'), member('u2', 'direct'), member('u3', 'direct'), member('t1', 'transitive')],
    evidence: [
      evidence('affiliation', ['u1', 'u2', 'u3']),
      evidence('affiliation', ['u1', 'u2']),
      evidence('client', ['u1', 'u2', 't1']),
      evidence('behavior', ['u1', 'u3']),
      evidence('behavior', ['u2', 't1']),
    ],
    lastObservedAt: now,
    totals: { direct: 7, transitive: 1, links: 3 },
  } as unknown as AccountCampaignGroup;

  it('counts the distinct axes of the evidence naming the account, with the uncut direct count', () => {
    expect(campaignFactFor(group, 'u1', now)).toEqual({ directMembers: 7, axes: 3 });
  });

  it('does not count an axis the account shares only with a transitive member', () => {
    expect(campaignFactFor(group, 'u2', now)).toEqual({ directMembers: 7, axes: 2 });
  });

  it('is null once the group is older than the age bound', () => {
    const at = (ms: number) => new Date(now.getTime() + ms);
    expect(campaignFactFor(group, 'u1', at(MAX_CAMPAIGN_GROUP_AGE_MS))).toEqual({ directMembers: 7, axes: 3 });
    expect(campaignFactFor(group, 'u1', at(MAX_CAMPAIGN_GROUP_AGE_MS + 1))).toBeNull();
  });

  it('is null for a transitive member, a non-member, and a detection with no group', () => {
    expect(campaignFactFor(group, 't1', now)).toBeNull();
    expect(campaignFactFor(group, 'stranger', now)).toBeNull();
    expect(campaignFactFor(null, 'u1', now)).toBeNull();
  });

  it('acts only on the members whose own evidence covers every axis, never on a transitive member', () => {
    const facts = ['u1', 'u2', 'u3', 't1'].map(userId =>
      quiet({ userId, creditsSpent: userId === 'u1' ? 9 : 0, campaign: campaignFactFor(group, userId, now) })
    );
    facts[1] = { ...facts[1], campaign: { directMembers: 7, axes: 3 } };
    expect(decideLinkRules(facts)).toMatchObject({ tier: 'limit', userIds: ['u1'], rules: ['campaignMember'] });
    expect(decideLinkRules(facts.slice(1))).toMatchObject({ tier: 'holdGrant', userIds: ['u2'] });
  });
});
