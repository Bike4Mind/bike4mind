import { describe, it, expect } from 'vitest';
import type { ISignupRiskScore, SignupRiskReviewState } from '@bike4mind/common';
import mongoose from 'mongoose';
import { User, userRepository } from './UserModel';
import { setupMongoTest } from '../../__test__/utils';

setupMongoTest();

let seq = 0;
const createUser = async (createdAt?: Date, reviewState?: SignupRiskReviewState) => {
  seq += 1;
  const user = await User.create({ username: `risk${seq}`, name: 'Risk', email: `risk${seq}@example.com` });
  // Raw driver write: mongoose timestamps make createdAt immutable through the model.
  const set: Record<string, unknown> = {};
  if (createdAt) set.createdAt = createdAt;
  if (reviewState) set.riskScore = { score: 10, signals: [], computedAt: new Date(), reviewState };
  if (Object.keys(set).length > 0) await User.collection.updateOne({ _id: user._id }, { $set: set });
  return user.id as string;
};

const proposal = (reviewState: SignupRiskReviewState, score = 70): ISignupRiskScore => ({
  score,
  signals: [{ signal: 'quickApiKey', points: 15, reason: 'First API key created 3 minutes after signup' }],
  computedAt: new Date('2026-10-26T12:00:00Z'),
  reviewState,
});

describe('UserRepository.setRiskScore', () => {
  it('stores the score, signals and proposed state on a user with none yet', async () => {
    const id = await createUser();

    await userRepository.setRiskScore(id, proposal('pending'));

    const stored = (await User.findById(id).lean())?.riskScore;
    expect(stored).toEqual(proposal('pending'));
  });

  it('lets scoring flag an account with no pending review', async () => {
    const id = await createUser(undefined, 'none');

    await userRepository.setRiskScore(id, proposal('pending'));

    expect((await User.findById(id).lean())?.riskScore?.reviewState).toBe('pending');
  });

  it('keeps a pending hold when the recomputed score drops below the review threshold', async () => {
    const id = await createUser(undefined, 'pending');
    await userRepository.setRiskScore(id, proposal('none', 5));
    const stored = (await User.findById(id).lean())?.riskScore;
    expect(stored?.reviewState).toBe('pending');
    expect(stored?.score).toBe(5);
  });

  it.each(['approved', 'banned'] as const)('keeps an admin ruling of %s, while refreshing the score', async ruling => {
    const id = await createUser(undefined, ruling);

    await userRepository.setRiskScore(id, proposal('pending', 90));

    const stored = (await User.findById(id).lean())?.riskScore;
    expect(stored?.reviewState).toBe(ruling);
    expect(stored?.score).toBe(90);
  });

  it('stores a reason that starts with $ as text, not a field path', async () => {
    const id = await createUser();
    const withDollar = proposal('none');
    withDollar.signals = [{ signal: 'fastSpend', points: 4, reason: '$email' }];

    await userRepository.setRiskScore(id, withDollar);

    expect((await User.findById(id).lean())?.riskScore?.signals[0].reason).toBe('$email');
  });
});

describe('UserRepository.setRiskScore review cause', () => {
  const grantHold = (): ISignupRiskScore => ({ ...proposal('pending', 0), reviewCause: 'grant_hold' });
  const cause = async (id: string) => (await User.findById(id).lean())?.riskScore?.reviewCause;

  it('stores the grant hold as the cause and keeps it while the score stays low', async () => {
    const id = await createUser(undefined, 'none');
    await userRepository.setRiskScore(id, grantHold());
    expect(await cause(id)).toBe('grant_hold');
    await userRepository.setRiskScore(id, grantHold());
    await userRepository.setRiskScore(id, proposal('none', 0));
    expect(await cause(id)).toBe('grant_hold');
  });

  it('drops the cause once a score needs review, and never takes it back', async () => {
    const id = await createUser();
    await userRepository.setRiskScore(id, grantHold());
    await userRepository.setRiskScore(id, proposal('pending'));
    expect(await cause(id)).toBeUndefined();
    await userRepository.setRiskScore(id, grantHold());
    expect(await cause(id)).toBeUndefined();
  });

  it('stays cleared, and pending, once an admin has kept the review', async () => {
    const id = await createUser();
    await userRepository.setRiskScore(id, grantHold());
    await userRepository.clearRiskReviewCause(id);
    await userRepository.setRiskScore(id, grantHold());
    expect(await cause(id)).toBeUndefined();
    expect((await User.findById(id).lean())?.riskScore?.reviewState).toBe('pending');
  });

  it.each(['pending', 'approved', 'banned'] as const)('takes no cause on a review already %s', async state => {
    const id = await createUser(undefined, state);
    await userRepository.setRiskScore(id, grantHold());
    expect(await cause(id)).toBeUndefined();
  });
});

describe('UserRepository.findRiskScoringCandidateIds', () => {
  const since = new Date('2026-10-12T00:00:00Z');
  const recent = new Date('2026-10-20T00:00:00Z');

  it('returns recent accounts whose review is not settled, in id order', async () => {
    const fresh = await createUser(recent);
    const pending = await createUser(recent, 'pending');
    await createUser(recent, 'approved');
    await createUser(recent, 'banned');
    await createUser(new Date('2026-09-01T00:00:00Z'));

    await expect(userRepository.findRiskScoringCandidateIds(since, { limit: 10 })).resolves.toEqual(
      [fresh, pending].sort()
    );
  });

  it('pages after the given id', async () => {
    const ids = [await createUser(recent), await createUser(recent), await createUser(recent)].sort();

    const first = await userRepository.findRiskScoringCandidateIds(since, { limit: 2 });
    const second = await userRepository.findRiskScoringCandidateIds(since, { afterId: first[1], limit: 2 });

    expect(first).toEqual(ids.slice(0, 2));
    expect(second).toEqual(ids.slice(2));
  });
});

describe('UserRepository.findPendingRiskReviews', () => {
  const scored = async (score: number, reviewState: SignupRiskReviewState, extra: Record<string, unknown> = {}) => {
    const id = await createUser();
    await User.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(id) },
      { $set: { riskScore: { score, signals: [], computedAt: new Date(), reviewState }, ...extra } }
    );
    return id;
  };

  it('returns unbanned pending accounts, highest score first, up to the limit', async () => {
    const mid = await scored(60, 'pending');
    const high = await scored(90, 'pending');
    const low = await scored(55, 'pending');
    await scored(95, 'approved');
    await scored(99, 'pending', { isBanned: true });
    await scored(10, 'none');

    const rows = await userRepository.findPendingRiskReviews(10);
    expect(rows.map(row => row.id)).toEqual([high, mid, low]);
    expect(await userRepository.findPendingRiskReviews(2).then(r => r.map(row => row.id))).toEqual([high, mid]);
  });

  it('returns the signup grant fields the queue reads to flag a held tranche', async () => {
    const signupGrant = { stage: 'signup', signupCredits: 12, unlockCredits: 28, creditsReleased: 0 };
    await scored(60, 'pending', { signupGrant, signupGrantAssessment: { band: 'review' } });

    const [row] = await userRepository.findPendingRiskReviews(10);
    expect(row.signupGrant).toMatchObject(signupGrant);
    expect(row.signupGrantAssessment?.band).toBe('review');
  });
});

describe('UserRepository.countPendingRiskReviews', () => {
  it('counts unbanned pending accounts with no limit', async () => {
    for (const state of ['pending', 'pending', 'pending', 'approved', 'none'] as const)
      await createUser(undefined, state);
    const banned = await createUser(undefined, 'pending');
    await User.collection.updateOne({ _id: new mongoose.Types.ObjectId(banned) }, { $set: { isBanned: true } });

    await expect(userRepository.countPendingRiskReviews()).resolves.toBe(3);
  });
});

describe('UserRepository.setRiskReviewState', () => {
  it('moves a review only from the expected state', async () => {
    const id = await createUser(undefined, 'pending');

    await expect(userRepository.setRiskReviewState(id, 'pending', 'approved')).resolves.toBe(true);
    await expect(userRepository.setRiskReviewState(id, 'pending', 'approved')).resolves.toBe(false);
    expect((await User.findById(id).lean())?.riskScore?.reviewState).toBe('approved');

    await expect(userRepository.setRiskReviewState(id, 'approved', 'pending')).resolves.toBe(true);
    expect((await User.findById(id).lean())?.riskScore?.reviewState).toBe('pending');
  });

  it('keeps an approval or its undo when a scorer writes a stale proposal', async () => {
    const id = await createUser(undefined, 'pending');
    await userRepository.setRiskReviewState(id, 'pending', 'approved');
    await userRepository.setRiskScore(id, proposal('pending'));
    expect((await User.findById(id).lean())?.riskScore?.reviewState).toBe('approved');

    await userRepository.setRiskReviewState(id, 'approved', 'pending');
    await userRepository.setRiskScore(id, proposal('none', 0));
    expect((await User.findById(id).lean())?.riskScore?.reviewState).toBe('pending');
  });

  it('does nothing for a user with no score', async () => {
    const id = await createUser();

    await expect(userRepository.setRiskReviewState(id, 'pending', 'approved')).resolves.toBe(false);
    expect((await User.findById(id).lean())?.riskScore).toBeUndefined();
  });
});

describe('UserRepository.autoApproveRiskReview', () => {
  const approval = { policy: 'settled_payment' as const, decidedAt: new Date('2026-11-01T00:00:00Z') };

  it('approves a pending review and records the policy', async () => {
    const id = await createUser(undefined, 'pending');

    await expect(userRepository.autoApproveRiskReview(id, approval)).resolves.toBe(true);
    const user = await User.findById(id).lean();
    expect(user?.riskScore?.reviewState).toBe('approved');
    expect(user?.riskReviewAutoApproval).toEqual(approval);
  });

  it.each([
    ['banned', { isBanned: true }],
    ['disputed', { disputePending: true }],
    ['suspended', { 'moderation.status': 'suspended' }],
    ['forfeited', { 'signupGrant.unlockForfeited': { cause: 'refund', at: new Date() } }],
    ['reopened by an admin', { riskReviewReopenedAt: new Date() }],
    ['refunded, disputed or fraud-warned', { paymentRiskEventAt: new Date() }],
  ])('refuses a %s account at write time', async (_label, set) => {
    const id = await createUser(undefined, 'pending');
    await User.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: set });

    await expect(userRepository.autoApproveRiskReview(id, approval)).resolves.toBe(false);
    expect((await User.findById(id).lean())?.riskScore?.reviewState).toBe('pending');
  });

  const heldTranche = (creditsReleased: number) => ({
    signupGrantAssessment: { band: 'review', status: 'evaluated' },
    signupGrant: { stage: 'signup', creditsReleased, signupCredits: 100 },
  });

  it('refuses an account whose signup tranche is held for review, and approves one fully released', async () => {
    const held = await createUser(undefined, 'pending');
    const released = await createUser(undefined, 'pending');
    await User.collection.updateOne({ _id: new mongoose.Types.ObjectId(held) }, { $set: heldTranche(40) });
    await User.collection.updateOne({ _id: new mongoose.Types.ObjectId(released) }, { $set: heldTranche(100) });

    await expect(userRepository.autoApproveRiskReview(held, approval)).resolves.toBe(false);
    await expect(userRepository.autoApproveRiskReview(released, approval)).resolves.toBe(true);
    expect((await User.findById(held).lean())?.riskScore?.reviewState).toBe('pending');
  });

  it('refuses a review that is no longer pending', async () => {
    const id = await createUser(undefined, 'approved');

    await expect(userRepository.autoApproveRiskReview(id, approval)).resolves.toBe(false);
    expect((await User.findById(id).lean())?.riskReviewAutoApproval).toBeUndefined();
  });

  it('is undone by an admin reopen, which clears the marker and blocks another automatic approval', async () => {
    const id = await createUser(undefined, 'pending');
    await userRepository.autoApproveRiskReview(id, approval);

    await expect(userRepository.setRiskReviewState(id, 'approved', 'pending')).resolves.toBe(true);
    const reopened = await User.findById(id).lean();
    expect(reopened?.riskReviewAutoApproval).toBeUndefined();
    expect(reopened?.riskReviewReopenedAt).toBeInstanceOf(Date);
    await expect(userRepository.findRiskAutoApprovals({ since: new Date(0), limit: 10 })).resolves.toEqual([]);
    await expect(userRepository.autoApproveRiskReview(id, approval)).resolves.toBe(false);
  });

  it('leaves no reopen marker when an admin approves', async () => {
    const id = await createUser(undefined, 'pending');

    await userRepository.setRiskReviewState(id, 'pending', 'approved');
    expect((await User.findById(id).lean())?.riskReviewReopenedAt).toBeUndefined();
  });
});

describe('UserRepository.findPendingRiskReviewIds', () => {
  const now = new Date('2026-11-03T12:00:00Z');

  it('returns unbanned pending accounts, least recently evaluated first, skipping those evaluated since the cutoff', async () => {
    const ids = [
      await createUser(undefined, 'pending'),
      await createUser(undefined, 'pending'),
      await createUser(undefined, 'pending'),
    ];
    const banned = await createUser(undefined, 'pending');
    await User.collection.updateOne({ _id: new mongoose.Types.ObjectId(banned) }, { $set: { isBanned: true } });
    await createUser(undefined, 'approved');

    const first = await userRepository.findPendingRiskReviewIds({ checkedBefore: now, limit: 2, heldGrants: false });
    await userRepository.markRiskReviewAutoChecked(first, now);
    const second = await userRepository.findPendingRiskReviewIds({ checkedBefore: now, limit: 2, heldGrants: false });

    expect(first).toEqual(ids.slice(0, 2));
    expect(second).toEqual(ids.slice(2));
  });

  it('rotates a run cap through the queue across runs', async () => {
    const ids = [
      await createUser(undefined, 'pending'),
      await createUser(undefined, 'pending'),
      await createUser(undefined, 'pending'),
    ];
    const run = async (at: Date) => {
      const page = await userRepository.findPendingRiskReviewIds({ checkedBefore: at, limit: 2, heldGrants: false });
      await userRepository.markRiskReviewAutoChecked(page, at);
      return page;
    };

    expect(await run(new Date('2026-11-03T10:00:00Z'))).toEqual(ids.slice(0, 2));
    expect(await run(new Date('2026-11-03T11:00:00Z'))).toEqual([ids[2], ids[0]]);
  });

  it('leaves out accounts that cannot be approved automatically', async () => {
    const eligible = await createUser(undefined, 'pending');
    const set = (id: string, fields: Record<string, unknown>) =>
      User.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: fields });
    await set(await createUser(undefined, 'pending'), { riskReviewReopenedAt: new Date() });
    await set(await createUser(undefined, 'pending'), { disputePending: true });
    await set(await createUser(undefined, 'pending'), { 'moderation.status': 'suspended' });
    await set(await createUser(undefined, 'pending'), { 'signupGrant.unlockForfeited': { at: new Date() } });
    await set(await createUser(undefined, 'pending'), { paymentRiskEventAt: new Date() });
    await set(await createUser(undefined, 'pending'), {
      signupGrantAssessment: { band: 'review', status: 'evaluated' },
      signupGrant: { stage: 'signup', creditsReleased: 0, signupCredits: 100 },
    });

    await expect(
      userRepository.findPendingRiskReviewIds({ checkedBefore: now, limit: 10, heldGrants: false })
    ).resolves.toEqual([eligible]);
  });
});

describe('UserRepository.findPendingRiskReviewIds with held grants', () => {
  it('adds held tranches whatever their review state, but none an admin or a payment event settled', async () => {
    const held = (creditsReleased = 0) => ({
      signupGrantAssessment: { band: 'review', status: 'evaluated' },
      signupGrant: { stage: 'signup', creditsReleased, signupCredits: 100 },
    });
    const create = async (state: 'pending' | 'approved', fields: Record<string, unknown> = {}) => {
      const id = await createUser(undefined, state);
      await User.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: fields });
      return id;
    };
    const expected = [await create('pending'), await create('pending', held()), await create('approved', held())];
    await create('approved', held(100));
    await create('approved', { ...held(), riskReviewReopenedAt: new Date() });
    await create('approved', { ...held(), paymentRiskEventAt: new Date() });

    await expect(
      userRepository.findPendingRiskReviewIds({ checkedBefore: new Date(), limit: 10, heldGrants: true })
    ).resolves.toEqual(expected);
  });
});

describe('UserRepository.recordPaymentRiskEvent', () => {
  it('keeps the first event time', async () => {
    const id = await createUser(undefined, 'pending');
    const first = new Date('2026-11-01T00:00:00Z');

    await userRepository.recordPaymentRiskEvent(id, first);
    await userRepository.recordPaymentRiskEvent(id, new Date('2026-11-02T00:00:00Z'));

    expect((await User.findById(id).lean())?.paymentRiskEventAt).toEqual(first);
  });
});

describe('UserRepository.findRiskAutoApprovals', () => {
  it('returns approved accounts approved automatically since the cutoff, newest first', async () => {
    const decided = (iso: string) => ({ policy: 'settled_payment' as const, decidedAt: new Date(iso) });
    const older = await createUser(undefined, 'pending');
    const newer = await createUser(undefined, 'pending');
    const stale = await createUser(undefined, 'pending');
    await userRepository.autoApproveRiskReview(older, decided('2026-11-01T00:00:00Z'));
    await userRepository.autoApproveRiskReview(newer, decided('2026-11-02T00:00:00Z'));
    await userRepository.autoApproveRiskReview(stale, decided('2026-09-01T00:00:00Z'));
    const byAdmin = await createUser(undefined, 'pending');
    await userRepository.setRiskReviewState(byAdmin, 'pending', 'approved');

    const rows = await userRepository.findRiskAutoApprovals({ since: new Date('2026-10-01T00:00:00Z'), limit: 10 });

    expect(rows.map(row => row.id)).toEqual([newer, older]);
  });

  it('leaves out banned accounts', async () => {
    const id = await createUser(undefined, 'pending');
    await userRepository.autoApproveRiskReview(id, { policy: 'settled_payment', decidedAt: new Date() });
    await User.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { isBanned: true } });

    await expect(userRepository.findRiskAutoApprovals({ since: new Date(0), limit: 10 })).resolves.toEqual([]);
  });
});

describe('UserRepository.reopenRiskAutoApproval', () => {
  const approval = { policy: 'settled_payment' as const, decidedAt: new Date('2026-11-01T00:00:00Z') };

  it('moves an automatic approval under the policy back to pending and hands it to admins', async () => {
    const id = await createUser(undefined, 'pending');
    await userRepository.autoApproveRiskReview(id, approval);

    await expect(userRepository.reopenRiskAutoApproval(id, 'settled_payment')).resolves.toBe(true);
    const user = await User.findById(id).lean();
    expect(user?.riskScore?.reviewState).toBe('pending');
    expect(user?.riskReviewAutoApproval).toBeUndefined();
    expect(user?.riskReviewReopenedAt).toBeInstanceOf(Date);
    await expect(userRepository.autoApproveRiskReview(id, approval)).resolves.toBe(false);
  });

  it('leaves an approval under another policy, or by an admin, alone', async () => {
    const quiet = await createUser(undefined, 'pending');
    await userRepository.autoApproveRiskReview(quiet, { ...approval, policy: 'quiet_account' });
    const byAdmin = await createUser(undefined, 'approved');

    await expect(userRepository.reopenRiskAutoApproval(quiet, 'settled_payment')).resolves.toBe(false);
    await expect(userRepository.reopenRiskAutoApproval(byAdmin, 'settled_payment')).resolves.toBe(false);
    expect((await User.findById(quiet).lean())?.riskScore?.reviewState).toBe('approved');
    expect((await User.findById(byAdmin).lean())?.riskScore?.reviewState).toBe('approved');
  });
});
