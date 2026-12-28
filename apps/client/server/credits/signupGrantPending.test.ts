import { describe, expect, it } from 'vitest';
import { PENDING_FREE_CREDITS_TAG, type SignupGrant, type SignupGrantAssessment } from '@bike4mind/common';
import { buildSignupGrantPending, type SignupGrantPendingInput } from './signupGrantPending';

const SCHEDULE = { dripCap: 900, dailyCredits: 50 };
const NO_REWARDS = { held: { count: 0, credits: 0 }, paused: { count: 0, credits: 0 } };

const grant = (overrides: Partial<SignupGrant> = {}): SignupGrant => ({
  stage: 'signup',
  signupCredits: 100,
  unlockCredits: 900,
  creditsReleased: 300,
  nextCondition: 'verification',
  dripCredits: 200,
  lastDripDay: '2026-11-03',
  ...overrides,
});

const build = (user: SignupGrantPendingInput['user'], extra: Partial<SignupGrantPendingInput> = {}) =>
  buildSignupGrantPending({
    user,
    schedule: SCHEDULE,
    rewards: NO_REWARDS,
    unlocksAfterPayment: false,
    viewerCanRelease: true,
    ...extra,
  });

describe('buildSignupGrantPending', () => {
  it('reports the schedule and remaining-to-drip of a granted account', () => {
    const pending = build({ signupGrant: grant(), emailVerified: true, tags: [] });
    expect(pending).toMatchObject({
      hasGrant: true,
      source: 'default',
      stage: 'signup',
      held: null,
      blocked: null,
      lastActivityCreditDay: '2026-11-03',
      schedule: {
        signupCredits: 100,
        unlockCredits: 900,
        received: 300,
        dripped: 200,
        dripCap: 900,
        dailyCredits: 50,
        remaining: 700,
        dripRemaining: 700,
      },
    });
    expect(pending.actions.block).toEqual({ available: true, reason: null, permitted: true });
    expect(pending.actions.releaseRemaining.available).toBe(true);
    expect(pending.actions.releaseHeld).toMatchObject({ available: false, reason: 'not_held' });
    expect(pending.actions.unblock).toMatchObject({ available: false, reason: 'not_blocked' });
  });

  it('never reports a negative drip remainder when the cap was lowered below what was dripped', () => {
    const pending = build({ signupGrant: grant({ dripCredits: 1200 }), tags: [] });
    expect(pending.schedule?.dripRemaining).toBe(0);
  });

  it('describes a held tranche and offers its release', () => {
    const pending = build({
      signupGrant: grant({ stage: 'signup', creditsReleased: 0, dripCredits: 0 }),
      signupGrantHeldReason: 'budget_exhausted',
      signupGrantHeldAt: new Date('2026-11-04T10:00:00Z'),
      pendingCreditGrant: 100,
      emailVerified: true,
      tags: [PENDING_FREE_CREDITS_TAG],
    });
    expect(pending.held).toEqual({ reason: 'budget_exhausted', since: '2026-11-04T10:00:00.000Z', credits: 100 });
    expect(pending.actions.releaseHeld).toEqual({ available: true, reason: null, permitted: true });
  });

  it('reports a held tranche on an account with no signup grant record', () => {
    const pending = build({
      signupGrantHeldReason: 'budget_exhausted',
      pendingCreditGrant: 100,
      emailVerified: true,
      tags: [PENDING_FREE_CREDITS_TAG],
    });
    expect(pending.hasGrant).toBe(false);
    expect(pending.held).toMatchObject({ credits: 100, since: null });
    expect(pending.actions.releaseHeld.available).toBe(true);
  });

  it('reads block state, paused rewards and offers unblock', () => {
    const pending = build(
      { signupGrant: grant({ blocked: { at: new Date('2026-11-04T09:00:00Z') } }), tags: [] },
      { rewards: { held: { count: 0, credits: 0 }, paused: { count: 2, credits: 40 } } }
    );
    expect(pending.blocked).toEqual({ at: '2026-11-04T09:00:00.000Z' });
    expect(pending.rewards).toEqual({ queuedCount: 0, queuedCredits: 0, pausedCount: 2, pausedCredits: 40 });
    expect(pending.actions.block).toMatchObject({ available: false, reason: 'already_blocked' });
    expect(pending.actions.unblock.available).toBe(true);
    expect(pending.actions.releaseRemaining).toMatchObject({ available: false, reason: 'blocked' });
  });

  it('reports nothing to drip once the drip is closed', () => {
    const forfeited = build({
      signupGrant: grant({ unlockForfeited: { cause: 'dispute', at: new Date('2026-11-04T00:00:00Z') } }),
      tags: [],
    });
    const verified = build({ signupGrant: grant({ stage: 'unlocked', unlockedBy: 'verification' }), tags: [] });
    expect(forfeited.schedule?.dripRemaining).toBe(0);
    expect(verified.schedule?.dripRemaining).toBe(0);
  });

  it('marks a grant package redemption', () => {
    expect(build({ signupGrant: grant(), grantPackageId: 'pkg-1', tags: [] }).source).toBe('package');
  });

  it('reports the invite and its bonus: undecided, settled with none, paid, or no invite at all', () => {
    const referral = { source: 'referral' as const, inviteId: 'inv-1', at: new Date('2026-11-01T00:00:00Z') };
    expect(build({ signupGrant: grant({ stage: 'pending_email' }), signupInvite: referral, tags: [] }).invite).toEqual({
      source: 'referral',
      bonusPaid: null,
    });
    expect(build({ signupGrant: grant({ inviteBonusPaid: 0 }), signupInvite: referral, tags: [] }).invite).toEqual({
      source: 'referral',
      bonusPaid: 0,
    });
    const organization = { ...referral, source: 'organization' as const, organizationId: 'org-1' };
    expect(build({ signupGrant: grant({ inviteBonusPaid: 25 }), signupInvite: organization, tags: [] }).invite).toEqual(
      { source: 'organization', bonusPaid: 25 }
    );
    expect(build({ signupGrant: grant({ inviteBonusPaid: 25 }), tags: [] }).invite).toBeNull();
  });

  it('reports no invite bonus, not pending, for an invited account that can never earn it', () => {
    const referral = { source: 'referral' as const, inviteId: 'inv-1', at: new Date('2026-11-01T00:00:00Z') };
    const forfeited = grant({ unlockForfeited: { cause: 'dispute', at: new Date('2026-11-02T00:00:00Z') } });
    const assessment = (credits: number): SignupGrantAssessment => ({
      band: credits === 100 ? 'full' : 'reduced',
      credits,
      score: null,
      reasons: [],
      missing: [],
      policyVersion: null,
      status: 'evaluated',
    });
    const paidOut = grant({ stage: 'unlocked', unlockedBy: 'verification', creditsReleased: 1000 });
    for (const user of [
      { signupInvite: referral, tags: [] },
      { signupGrant: forfeited, signupInvite: referral, tags: [] },
      { signupGrant: grant(), signupGrantAssessment: assessment(40), signupInvite: referral, tags: [] },
      { signupGrant: grant(), signupInvite: referral, tags: [] },
      { signupGrant: paidOut, signupGrantAssessment: assessment(100), signupInvite: referral, tags: [] },
    ]) {
      expect(build(user).invite).toEqual({ source: 'referral', bonusPaid: 0 });
    }
    expect(
      build({ signupGrant: grant(), signupGrantAssessment: assessment(100), signupInvite: referral, tags: [] }).invite
    ).toEqual({ source: 'referral', bonusPaid: null });
    const organization = { ...referral, source: 'organization' as const, organizationId: 'org-1' };
    expect(
      build({ signupGrant: paidOut, signupGrantAssessment: assessment(100), signupInvite: organization, tags: [] })
        .invite
    ).toEqual({ source: 'organization', bonusPaid: null });
  });

  it('answers an account with no grant: nothing pending and every action explains itself', () => {
    const pending = build({ tags: [] });
    expect(pending).toMatchObject({
      hasGrant: false,
      source: null,
      stage: null,
      schedule: null,
      held: null,
      invite: null,
    });
    expect(pending.actions.block).toMatchObject({ available: false, reason: 'no_grant' });
    expect(pending.actions.releaseRemaining).toMatchObject({ available: false, reason: 'no_grant' });
    expect(pending.actions.releaseHeld).toMatchObject({ available: false, reason: 'no_grant' });
  });

  it('withholds release-remaining from a delegated admin but leaves the other actions permitted', () => {
    const pending = build({ signupGrant: grant(), tags: [] }, { viewerCanRelease: false });
    expect(pending.actions.releaseRemaining.permitted).toBe(false);
    expect(pending.actions.block.permitted).toBe(true);
    expect(pending.actions.releaseHeld.permitted).toBe(true);
  });

  it('counts queued rewards separately from paused ones', () => {
    const pending = build(
      { signupGrant: grant(), tags: [] },
      { rewards: { held: { count: 3, credits: 75 }, paused: { count: 0, credits: 0 } } }
    );
    expect(pending.rewards).toMatchObject({ queuedCount: 3, queuedCredits: 75, pausedCount: 0 });
  });

  describe('review hold', () => {
    const assessment = (overrides: Partial<SignupGrantAssessment> = {}): SignupGrantAssessment => ({
      band: 'review',
      credits: 0,
      score: 8,
      reasons: ['torExit', 'usernamePatternSignups'],
      missing: [],
      policyVersion: 'synthetic',
      status: 'evaluated',
      signals: { torExit: true, usernamePatternSignups: 12 },
      ...overrides,
    });
    const held = grant({ creditsReleased: 0, dripCredits: 0 });

    it('explains an unpaid tranche in the review band', () => {
      expect(build({ signupGrant: held, signupGrantAssessment: assessment(), tags: [] }).reviewHold).toEqual({
        queued: true,
        unlocksAfterPayment: false,
        reasons: ['Signed up from a Tor exit', '12 other signups this week share this username pattern'],
      });
    });

    it('passes on whether a settled payment unlocks it', () => {
      const user = { signupGrant: held, signupGrantAssessment: assessment(), tags: [] };
      expect(build(user, { unlocksAfterPayment: true }).reviewHold).toMatchObject({ unlocksAfterPayment: true });
    });

    it('marks an unreadable policy as held but not queued', () => {
      const unreadable = assessment({ status: 'unavailable', score: null, reasons: [], signals: undefined });
      expect(build({ signupGrant: held, signupGrantAssessment: unreadable, tags: [] }).reviewHold).toEqual({
        queued: false,
        unlocksAfterPayment: false,
        reasons: ['The signup policy could not be read.'],
      });
    });

    it.each([
      ['a released tranche', grant({ creditsReleased: 100 }), assessment()],
      ['a full band', held, assessment({ band: 'full', status: 'disabled' })],
      ['no assessment', held, undefined],
    ])('says nothing for %s', (_, signupGrant, signupGrantAssessment) => {
      expect(build({ signupGrant, signupGrantAssessment, tags: [] }).reviewHold).toBeNull();
    });

    const reduced = assessment({ band: 'reduced', credits: 100, score: 4, reasons: ['torExit'] });

    it('explains a reduced tranche without calling it held', () => {
      const partlyPaid = grant({ creditsReleased: 100, dripCredits: 0 });
      expect(build({ signupGrant: partlyPaid, signupGrantAssessment: reduced, tags: [] })).toMatchObject({
        reviewHold: null,
        reducedReasons: ['Signed up from a Tor exit'],
      });
    });

    it.each([
      ['the grant is fully released', grant({ stage: 'unlocked' }), reduced],
      ['the policy is disabled', held, assessment({ band: 'reduced', status: 'disabled', reasons: [] })],
      ['the tranche is held', held, assessment()],
    ])('gives no reduced reasons when %s', (_, signupGrant, signupGrantAssessment) => {
      expect(build({ signupGrant, signupGrantAssessment, tags: [] }).reducedReasons).toBeNull();
    });
  });
});
