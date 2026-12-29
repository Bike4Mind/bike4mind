import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Types } from 'mongoose';
import { ApiKeyStatus } from '@bike4mind/common';
import { setupMongoTest } from '../../../__test__/utils';
import { User } from '../../auth/UserModel';
import { UserApiKey } from '../../auth/UserApiKeyModel';
import {
  ShadowDetectionModel,
  shadowDetectionRepository,
  type RecordShadowDetectionInput,
} from './ShadowDetectionModel';

const detection = (overrides: Partial<RecordShadowDetectionInput> = {}): RecordShadowDetectionInput => ({
  detector: 'signupNetworkBurst',
  policyVersion: 1,
  wouldAction: 'contain',
  summary: '3 self-serve signups from one IP in 180 minutes',
  userIds: ['u1'],
  network: { ip: '203.0.113.7', asn: 64500, asnOrg: 'Example Cloud', country: 'US', hosting: true },
  signals: [{ key: 'ipSignups', label: 'Signups from this IP', observed: 3, threshold: 1 }],
  windowMinutes: 180,
  group: null,
  payment: null,
  detectedAt: new Date('2026-10-01T00:00:00Z'),
  ...overrides,
});

const grade = (
  id: string,
  expectedRevision: number,
  verdict: 'confirmed_abuse' | 'legitimate_human' | 'legitimate_automation'
) =>
  shadowDetectionRepository.addVerdict({
    id,
    expectedRevision,
    verdict,
    reason: 'Checked the cohort',
    reviewerId: 'admin1',
  });

describe('shadowDetectionRepository', () => {
  setupMongoTest();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(async () => {
    await ShadowDetectionModel.deleteMany({});
  });

  it('records a detection and lists it unreviewed', async () => {
    const id = await shadowDetectionRepository.record(detection());

    const { data, truncated } = await shadowDetectionRepository.list({ limit: 10 });
    expect(truncated).toBe(false);
    expect(data).toEqual([
      {
        id,
        ...detection(),
        verdict: null,
        verdicts: [],
        revision: 0,
      },
    ]);
  });

  it('round-trips the payment evidence of a paymentRisk detection', async () => {
    const paymentDetection = detection({
      detector: 'paymentRisk',
      wouldAction: 'contain',
      network: null,
      payment: {
        paymentIntentId: 'pi_1',
        chargeId: null,
        kind: 'subscription',
        outcome: 'failed',
        amount: null,
        currency: null,
        riskLevel: null,
        livemode: true,
      },
    });
    const id = await shadowDetectionRepository.record(paymentDetection);

    const { data } = await shadowDetectionRepository.list({ detector: 'paymentRisk', limit: 10 });
    expect(data).toEqual([{ id, ...paymentDetection, verdict: null, verdicts: [], revision: 0 }]);
  });

  it('reads a record written before payment evidence existed as having none', async () => {
    const { payment: _payment, ...legacy } = detection();
    await ShadowDetectionModel.collection.insertOne({ ...legacy, verdict: null, verdicts: [], revision: 0 });

    const { data } = await shadowDetectionRepository.list({ limit: 10 });
    expect(data[0]?.payment).toBeNull();
  });

  it('lists newest first, filters by detector and verdict, and reports truncation', async () => {
    const older = await shadowDetectionRepository.record(detection({ detectedAt: new Date('2026-10-01T00:00:00Z') }));
    const newer = await shadowDetectionRepository.record(detection({ detectedAt: new Date('2026-10-02T00:00:00Z') }));
    await grade(older, 0, 'confirmed_abuse');

    const all = await shadowDetectionRepository.list({ limit: 10 });
    expect(all.data.map(item => item.id)).toEqual([newer, older]);

    const capped = await shadowDetectionRepository.list({ limit: 1 });
    expect(capped).toMatchObject({ truncated: true, data: [{ id: newer }] });

    const unreviewed = await shadowDetectionRepository.list({ verdict: 'unreviewed', limit: 10 });
    expect(unreviewed.data.map(item => item.id)).toEqual([newer]);

    const confirmed = await shadowDetectionRepository.list({
      detector: 'signupNetworkBurst',
      verdict: 'confirmed_abuse',
      limit: 10,
    });
    expect(confirmed.data.map(item => item.id)).toEqual([older]);
  });

  it('counts open detections for a user, leaving out those judged legitimate', async () => {
    await shadowDetectionRepository.record(detection({ userIds: ['u1', 'u2'] }));
    await grade(await shadowDetectionRepository.record(detection({ userIds: ['u1'] })), 0, 'confirmed_abuse');
    await grade(await shadowDetectionRepository.record(detection({ userIds: ['u1'] })), 0, 'legitimate_human');
    await ShadowDetectionModel.updateOne(
      { _id: await shadowDetectionRepository.record(detection({ userIds: ['u1'] })) },
      { $set: { verdict: 'legitimate_automation' } }
    );

    expect(await shadowDetectionRepository.countOpenForUser('u1')).toBe(2);
    expect(await shadowDetectionRepository.countOpenForUser('u2')).toBe(1);
    expect(await shadowDetectionRepository.countOpenForUser('u3')).toBe(0);
  });

  it('counts open detections for a user from one detector only', async () => {
    await shadowDetectionRepository.record(detection({ detector: 'signupNetworkBurst', userIds: ['u1'] }));
    await shadowDetectionRepository.record(detection({ detector: 'accountCampaign', userIds: ['u1', 'u2'] }));
    await grade(
      await shadowDetectionRepository.record(detection({ detector: 'accountCampaign', userIds: ['u2'] })),
      0,
      'legitimate_human'
    );

    expect(await shadowDetectionRepository.countOpenForUser('u1', 'accountCampaign')).toBe(1);
    expect(await shadowDetectionRepository.countOpenForUser('u2', 'accountCampaign')).toBe(1);
    expect(await shadowDetectionRepository.countOpenForUser('u1', 'youngAccountSpend')).toBe(0);
  });

  it('lists full detections naming a user from the given detectors, newest first', async () => {
    const older = await shadowDetectionRepository.record(
      detection({ detector: 'accountCampaign', userIds: ['u1', 'u2'], detectedAt: new Date('2026-01-01') })
    );
    const newer = await shadowDetectionRepository.record(
      detection({ detector: 'signupNetworkBurst', userIds: ['u1', 'u3'], detectedAt: new Date('2026-01-02') })
    );
    await shadowDetectionRepository.record(detection({ detector: 'youngAccountSpend', userIds: ['u1'] }));
    await shadowDetectionRepository.record(detection({ detector: 'accountCampaign', userIds: ['u4'] }));

    const listed = await shadowDetectionRepository.listForUser('u1', {
      detectors: ['accountCampaign', 'signupNetworkBurst'],
      limit: 10,
    });
    expect(listed).toMatchObject({ truncated: false });
    expect(listed.data.map(item => [item.id, item.userIds])).toEqual([
      [newer, ['u1', 'u3']],
      [older, ['u1', 'u2']],
    ]);

    const capped = await shadowDetectionRepository.listForUser('u1', {
      detectors: ['accountCampaign', 'signupNetworkBurst'],
      limit: 1,
    });
    expect(capped).toMatchObject({ truncated: true, data: [{ id: newer }] });
  });

  it('adds a verdict and bumps the revision', async () => {
    const id = await shadowDetectionRepository.record(detection());

    const result = await grade(id, 0, 'confirmed_abuse');

    expect(result.status).toBe('updated');
    if (result.status !== 'updated') return;
    expect(result.item.verdict).toBe('confirmed_abuse');
    expect(result.item.revision).toBe(1);
    expect(result.item.verdicts).toEqual([
      {
        verdict: 'confirmed_abuse',
        reason: 'Checked the cohort',
        reviewerId: 'admin1',
        reviewedAt: expect.any(Date),
        source: 'review',
      },
    ]);
  });

  it('rejects a stale revision with the current record and leaves it unchanged', async () => {
    const id = await shadowDetectionRepository.record(detection());
    await grade(id, 0, 'confirmed_abuse');

    const result = await grade(id, 0, 'legitimate_human');

    expect(result).toMatchObject({ status: 'conflict', item: { id, verdict: 'confirmed_abuse', revision: 1 } });
    const stored = await ShadowDetectionModel.findById(id).lean();
    expect(stored?.verdicts).toHaveLength(1);
  });

  it('keeps earlier verdicts when a correction is appended', async () => {
    const id = await shadowDetectionRepository.record(detection());
    await grade(id, 0, 'confirmed_abuse');

    const result = await grade(id, 1, 'legitimate_human');

    expect(result).toMatchObject({ status: 'updated', item: { verdict: 'legitimate_human', revision: 2 } });
    if (result.status !== 'updated') return;
    expect(result.item.verdicts.map(entry => entry.verdict)).toEqual(['confirmed_abuse', 'legitimate_human']);
  });

  it('reports a missing record as not found', async () => {
    await expect(grade('a'.repeat(24), 0, 'confirmed_abuse')).resolves.toEqual({ status: 'not_found' });
  });

  it('summarizes counts per detector and policy version on the latest verdict', async () => {
    const [first, second] = await Promise.all([
      shadowDetectionRepository.record(detection()),
      shadowDetectionRepository.record(detection()),
      shadowDetectionRepository.record(detection()),
      shadowDetectionRepository.record(detection({ policyVersion: 2 })),
    ]);
    await grade(first, 0, 'confirmed_abuse');
    await grade(second, 0, 'confirmed_abuse');
    await grade(second, 1, 'legitimate_human');

    await expect(shadowDetectionRepository.summarize()).resolves.toEqual([
      {
        detector: 'signupNetworkBurst',
        policyVersion: 2,
        recorded: 1,
        unreviewed: 1,
        noAction: 0,
        confirmedAbuse: 0,
        legitimateHuman: 0,
        legitimateAutomation: 0,
        insufficientEvidence: 0,
        automated: 0,
      },
      {
        detector: 'signupNetworkBurst',
        policyVersion: 1,
        recorded: 3,
        unreviewed: 1,
        noAction: 0,
        confirmedAbuse: 1,
        legitimateHuman: 1,
        legitimateAutomation: 0,
        insufficientEvidence: 0,
        automated: 0,
      },
    ]);
  });

  it('counts would-not-act records as recorded but keeps their verdicts out of precision', async () => {
    const [acted, notActed] = await Promise.all([
      shadowDetectionRepository.record(detection({ detector: 'signupDomainHold', wouldAction: 'confirmHold' })),
      shadowDetectionRepository.record(detection({ detector: 'signupDomainHold', wouldAction: 'none' })),
      shadowDetectionRepository.record(detection({ detector: 'signupDomainHold', wouldAction: 'none' })),
    ]);
    await grade(acted, 0, 'confirmed_abuse');
    await grade(notActed, 0, 'legitimate_human');

    await expect(shadowDetectionRepository.summarize()).resolves.toEqual([
      {
        detector: 'signupDomainHold',
        policyVersion: 1,
        recorded: 3,
        unreviewed: 1,
        noAction: 2,
        confirmedAbuse: 1,
        legitimateHuman: 0,
        legitimateAutomation: 0,
        insufficientEvidence: 0,
        automated: 0,
      },
    ]);
    const listed = await shadowDetectionRepository.list({ detector: 'signupDomainHold', limit: 10 });
    expect(listed.data).toHaveLength(3);
  });

  it('excludes detectors in the unreviewed query so they never take a slot from the limit', async () => {
    const since = new Date('2026-09-01T00:00:00Z');
    const older = await shadowDetectionRepository.record(detection({ detectedAt: new Date('2026-10-01T00:00:00Z') }));
    await Promise.all(
      [2, 3, 4].map(day =>
        shadowDetectionRepository.record(
          detection({
            detector: 'signupDomainHold',
            wouldAction: 'none',
            detectedAt: new Date(`2026-10-0${day}T00:00:00Z`),
          })
        )
      )
    );

    const unfiltered = await shadowDetectionRepository.listUnreviewedSince(since, 1);
    expect(unfiltered[0]?.detector).toBe('signupDomainHold');

    const filtered = await shadowDetectionRepository.listUnreviewedSince(since, 1, {
      excludeDetectors: ['signupDomainHold'],
    });
    expect(filtered.map(item => item.id)).toEqual([older]);
  });

  it('bounds the unreviewed window above, excluding a detection at or after until', async () => {
    const since = new Date('2026-10-01T00:00:00Z');
    const until = new Date('2026-10-02T00:00:00Z');
    const inside = await shadowDetectionRepository.record(detection({ detectedAt: new Date('2026-10-01T12:00:00Z') }));
    await shadowDetectionRepository.record(detection({ detectedAt: until }));
    await shadowDetectionRepository.record(detection({ detectedAt: new Date('2026-10-03T00:00:00Z') }));

    const bounded = await shadowDetectionRepository.listUnreviewedSince(since, 10, { until });
    const open = await shadowDetectionRepository.listUnreviewedSince(since, 10);

    expect(bounded.map(item => item.id)).toEqual([inside]);
    expect(open).toHaveLength(3);
  });

  it('finds detections naming any of the users, newest first, up to the limit', async () => {
    const older = await shadowDetectionRepository.record(
      detection({ userIds: ['u1', 'u2'], detectedAt: new Date('2026-10-01T00:00:00Z') })
    );
    const newer = await shadowDetectionRepository.record(
      detection({ userIds: ['u3'], detectedAt: new Date('2026-10-02T00:00:00Z') })
    );
    await shadowDetectionRepository.record(detection({ userIds: ['u9'] }));

    const found = await shadowDetectionRepository.findForUsers(['u2', 'u3'], 10);

    expect(found).toEqual([
      { id: newer, detector: 'signupNetworkBurst', userIds: ['u3'], detectedAt: new Date('2026-10-02T00:00:00Z') },
      {
        id: older,
        detector: 'signupNetworkBurst',
        userIds: ['u2'],
        detectedAt: new Date('2026-10-01T00:00:00Z'),
      },
    ]);
    await expect(shadowDetectionRepository.findForUsers(['u2', 'u3'], 1)).resolves.toHaveLength(1);
    await expect(shadowDetectionRepository.findForUsers([], 10)).resolves.toEqual([]);
  });

  it('returns only the requested accounts of a detection that names others', async () => {
    const id = await shadowDetectionRepository.record(detection({ userIds: ['u1', 'u2', 'u3', 'u4'] }));

    const found = await shadowDetectionRepository.findForUsers(['u2', 'u4', 'u8'], 10);

    expect(found.map(item => ({ id: item.id, userIds: item.userIds }))).toEqual([{ id, userIds: ['u2', 'u4'] }]);
  });

  it('declares the retention TTL on detectedAt', async () => {
    const ttl = ShadowDetectionModel.schema.indexes().find(([, options]) => options?.expireAfterSeconds !== undefined);
    expect(ttl).toEqual([{ detectedAt: 1 }, expect.objectContaining({ expireAfterSeconds: 365 * 24 * 60 * 60 })]);
  });

  describe('account status verdicts', () => {
    const SUSPENDED = 'Abuse / automated signups';
    const REINSTATED = 'Suspended in error';
    const userId = new Types.ObjectId().toString();
    const peerId = new Types.ObjectId().toString();

    beforeEach(async () => {
      await User.collection.deleteMany({});
    });

    const suspend = () =>
      shadowDetectionRepository.gradeForSuspension({ userId, reason: SUSPENDED, reviewerId: 'admin1' });
    const reinstate = () =>
      shadowDetectionRepository.gradeForReinstatement({ userId, reason: REINSTATED, reviewerId: 'admin2' });
    const stored = async (id: string) => (await shadowDetectionRepository.findById(id))!;

    it('grades every ungraded detection naming a suspended account confirmed abuse', async () => {
      const burst = await shadowDetectionRepository.record(detection({ userIds: [userId, peerId] }));
      const spend = await shadowDetectionRepository.record(
        detection({ detector: 'youngAccountSpend', userIds: [userId], network: null })
      );
      const unrelated = await shadowDetectionRepository.record(detection({ userIds: [peerId] }));

      const graded = await suspend();

      expect(graded.map(item => item.id).sort()).toEqual([burst, spend].sort());
      expect((await stored(burst)).verdicts).toEqual([
        {
          verdict: 'confirmed_abuse',
          reason: SUSPENDED,
          reviewerId: 'admin1',
          reviewedAt: expect.any(Date),
          source: 'suspension',
          accountId: userId,
        },
      ]);
      expect(await stored(spend)).toMatchObject({ verdict: 'confirmed_abuse', revision: 1 });
      expect(await stored(unrelated)).toMatchObject({ verdict: null, revision: 0 });
    });

    it('leaves a detection a reviewer already graded untouched on suspension', async () => {
      const id = await shadowDetectionRepository.record(detection({ userIds: [userId] }));
      await grade(id, 0, 'legitimate_human');

      expect(await suspend()).toEqual([]);
      expect(await stored(id)).toMatchObject({ verdict: 'legitimate_human', revision: 1 });
    });

    it('appends legitimate human use after the suspension verdict on reinstatement', async () => {
      const id = await shadowDetectionRepository.record(detection({ userIds: [userId] }));
      await suspend();

      const graded = await reinstate();

      expect(graded.map(item => item.id)).toEqual([id]);
      const item = await stored(id);
      expect(item.verdict).toBe('legitimate_human');
      expect(item.verdicts.map(entry => [entry.verdict, entry.source])).toEqual([
        ['confirmed_abuse', 'suspension'],
        ['legitimate_human', 'reinstatement'],
      ]);
    });

    describe('undoing a suspension', () => {
      const undo = (account = userId) =>
        shadowDetectionRepository.revertSuspensionGrades({ userId: account, reason: REINSTATED, reviewerId: 'admin1' });

      it('removes the grade the suspension recorded and leaves the detection unreviewed', async () => {
        const id = await shadowDetectionRepository.record(detection({ userIds: [userId, peerId] }));
        await suspend();

        const reverted = await undo();

        expect(reverted.map(item => item.id)).toEqual([id]);
        expect(await stored(id)).toMatchObject({ verdict: null, verdicts: [], revision: 2 });
      });

      it('restores the verdict an earlier reinstatement recorded', async () => {
        const id = await shadowDetectionRepository.record(detection({ userIds: [userId] }));
        await suspend();
        await reinstate();
        await suspend();

        await undo();

        const item = await stored(id);
        expect(item.verdict).toBe('legitimate_human');
        expect(item.verdicts.map(entry => entry.source)).toEqual(['suspension', 'reinstatement']);
      });

      it("leaves a grade recorded by another account's suspension when that account no longer exists", async () => {
        const id = await shadowDetectionRepository.record(detection({ userIds: [userId, peerId] }));
        await shadowDetectionRepository.gradeForSuspension({ userId: peerId, reason: SUSPENDED, reviewerId: 'admin1' });

        expect(await undo()).toEqual([]);
        expect(await stored(id)).toMatchObject({ verdict: 'confirmed_abuse', revision: 1 });
      });

      it('leaves the grade in place while another account in the burst is still suspended', async () => {
        await User.collection.insertOne({ _id: new Types.ObjectId(peerId), isBanned: true });
        const id = await shadowDetectionRepository.record(detection({ userIds: [userId, peerId] }));
        await suspend();

        expect(await undo()).toEqual([]);
        const item = await stored(id);
        expect(item).toMatchObject({ verdict: 'confirmed_abuse', revision: 1 });
        expect(item.verdicts).toHaveLength(1);
      });

      describe('when several accounts were suspended together', () => {
        const thirdId = new Types.ObjectId().toString();
        const members = [userId, peerId, thirdId];
        const setBanned = (account: string, isBanned: boolean) =>
          User.collection.updateOne({ _id: new Types.ObjectId(account) }, { $set: { isBanned } }, { upsert: true });
        // The account change commits before grading runs, so each step writes isBanned first.
        const suspendAll = async () => {
          for (const account of members) {
            await setBanned(account, true);
            await shadowDetectionRepository.gradeForSuspension({
              userId: account,
              reason: SUSPENDED,
              reviewerId: 'admin1',
            });
          }
        };
        const reinstateByUndo = async (account: string) => {
          await setBanned(account, false);
          return undo(account);
        };

        it('removes the grade once the last account is undone, in suspend order', async () => {
          const id = await shadowDetectionRepository.record(detection({ userIds: members }));
          await suspendAll();

          expect(await reinstateByUndo(userId)).toEqual([]);
          expect(await reinstateByUndo(peerId)).toEqual([]);
          expect(await stored(id)).toMatchObject({ verdict: 'confirmed_abuse', revision: 1 });

          expect((await reinstateByUndo(thirdId)).map(item => item.id)).toEqual([id]);
          expect(await stored(id)).toMatchObject({ verdict: null, verdicts: [], revision: 2 });
        });

        it.each([
          ['the account whose suspension set the grade', userId],
          ['another account', peerId],
        ])('keeps the grade while the undo of %s has failed, and removes it on the retry', async (_label, failed) => {
          const id = await shadowDetectionRepository.record(detection({ userIds: members }));
          await suspendAll();

          for (const account of members.filter(member => member !== failed)) await reinstateByUndo(account);
          expect(await stored(id)).toMatchObject({ verdict: 'confirmed_abuse', revision: 1 });

          await reinstateByUndo(failed);
          expect(await stored(id)).toMatchObject({ verdict: null, verdicts: [], revision: 2 });
        });

        it('restores the verdict the detection had before the suspensions', async () => {
          const id = await shadowDetectionRepository.record(detection({ userIds: members }));
          await reinstate();
          await suspendAll();

          for (const account of members) await reinstateByUndo(account);

          const item = await stored(id);
          expect(item.verdict).toBe('legitimate_human');
          expect(item.verdicts.map(entry => entry.source)).toEqual(['reinstatement']);
        });
      });

      it('never removes a reviewer verdict', async () => {
        const id = await shadowDetectionRepository.record(detection({ userIds: [userId] }));
        await grade(id, 0, 'confirmed_abuse');

        expect(await undo()).toEqual([]);
        expect(await stored(id)).toMatchObject({ verdict: 'confirmed_abuse', revision: 1 });
      });
    });

    it('grades an ungraded detection legitimate human use on reinstatement', async () => {
      const id = await shadowDetectionRepository.record(detection({ userIds: [userId] }));

      await reinstate();

      expect(await stored(id)).toMatchObject({ verdict: 'legitimate_human', revision: 1 });
    });

    it('never overrides a reviewer verdict on reinstatement, including one from before sources existed', async () => {
      const reviewed = await shadowDetectionRepository.record(detection({ userIds: [userId] }));
      await grade(reviewed, 0, 'confirmed_abuse');
      const legacy = await shadowDetectionRepository.record(detection({ userIds: [userId] }));
      await ShadowDetectionModel.updateOne(
        { _id: legacy },
        {
          $set: { verdict: 'insufficient_evidence', revision: 1 },
          $push: {
            verdicts: { verdict: 'insufficient_evidence', reason: 'Old', reviewerId: 'a', reviewedAt: new Date() },
          },
        }
      );

      expect(await reinstate()).toEqual([]);
      expect(await stored(reviewed)).toMatchObject({ verdict: 'confirmed_abuse', revision: 1 });
      expect(await stored(legacy)).toMatchObject({ verdict: 'insufficient_evidence', revision: 1 });
    });

    it('keeps a burst graded while another account in it is still suspended', async () => {
      await User.collection.insertOne({ _id: new Types.ObjectId(peerId), isBanned: true });
      const id = await shadowDetectionRepository.record(detection({ userIds: [userId, peerId] }));
      await suspend();

      expect(await reinstate()).toEqual([]);
      expect(await stored(id)).toMatchObject({ verdict: 'confirmed_abuse', revision: 1 });
    });

    it('grades a detection confirmed abuse again when the account is suspended after a reinstatement', async () => {
      const id = await shadowDetectionRepository.record(detection({ userIds: [userId] }));
      await suspend();
      await reinstate();

      expect((await suspend()).map(item => item.id)).toEqual([id]);
      expect(await stored(id)).toMatchObject({ verdict: 'confirmed_abuse', revision: 3 });
    });

    it('does not repeat confirmed abuse on a second suspension', async () => {
      const id = await shadowDetectionRepository.record(detection({ userIds: [userId] }));
      await suspend();

      expect(await suspend()).toEqual([]);
      expect((await stored(id)).verdicts).toHaveLength(1);
    });

    it('does not repeat legitimate human use on a second reinstatement', async () => {
      const id = await shadowDetectionRepository.record(detection({ userIds: [userId] }));
      await reinstate();

      expect(await reinstate()).toEqual([]);
      expect((await stored(id)).verdicts).toHaveLength(1);
    });
  });

  describe('list context', () => {
    const at = (iso: string) => new Date(iso);
    const insertUser = (fields: Record<string, unknown>) => {
      const _id = new Types.ObjectId();
      return User.collection.insertOne({ _id, ...fields }).then(() => _id.toString());
    };

    beforeEach(async () => {
      await User.collection.deleteMany({});
      await UserApiKey.collection.deleteMany({});
    });

    it('reports each named account status, signup method, balance and active API keys', async () => {
      const active = await insertUser({ currentCredits: 120, acquisition: { signupMethod: 'google' } });
      const suspended = await insertUser({
        isBanned: true,
        currentCredits: 0,
        authProviders: [{ strategy: 'github' }],
      });
      const deleted = await insertUser({ deletedAt: new Date() });
      const missing = new Types.ObjectId().toString();
      const past = new Date(Date.now() - 60_000);
      await UserApiKey.collection.insertMany([
        { userId: active, status: ApiKeyStatus.ACTIVE, expiresAt: null, deletedAt: null },
        { userId: active, status: ApiKeyStatus.REVOKED, expiresAt: null, deletedAt: null },
        { userId: active, status: ApiKeyStatus.ACTIVE, expiresAt: past, deletedAt: null },
        { userId: active, status: ApiKeyStatus.ACTIVE, expiresAt: null, deletedAt: past },
        { userId: deleted, status: ApiKeyStatus.ACTIVE, expiresAt: null, deletedAt: null },
        { userId: missing, status: ApiKeyStatus.ACTIVE, expiresAt: null, deletedAt: null },
      ]);
      const id = await shadowDetectionRepository.record(
        detection({ detector: 'youngAccountSpend', network: null, userIds: [active, suspended, deleted, missing] })
      );

      const { accounts } = await shadowDetectionRepository.listContext([
        (await shadowDetectionRepository.findById(id))!,
      ]);

      expect(accounts).toEqual([
        {
          userId: active,
          status: 'active',
          signupMethod: 'google',
          currentCredits: 120,
          activeApiKeys: 1,
          sameMailboxAccounts: 0,
        },
        {
          userId: suspended,
          status: 'suspended',
          signupMethod: 'github',
          currentCredits: 0,
          activeApiKeys: 0,
          sameMailboxAccounts: 0,
        },
        {
          userId: deleted,
          status: 'deleted',
          signupMethod: 'email',
          currentCredits: null,
          activeApiKeys: 1,
          sameMailboxAccounts: 0,
        },
        {
          userId: missing,
          status: 'missing',
          signupMethod: null,
          currentCredits: null,
          activeApiKeys: 1,
          sameMailboxAccounts: 0,
        },
      ]);
    });

    it('counts the other accounts on a named account mailbox, and returns no address', async () => {
      const create = async (email: string) =>
        String((await User.create({ username: `u-${new Types.ObjectId()}`, name: 'Alias', email }))._id);
      const actor = await create('sam.lee+one@gmail.com');
      await create('samlee+two@googlemail.com');
      await create('sam.lee@example.com');
      const id = await shadowDetectionRepository.record(
        detection({ detector: 'youngAccountSpend', network: null, userIds: [actor] })
      );

      const context = await shadowDetectionRepository.listContext([(await shadowDetectionRepository.findById(id))!]);

      expect(context.accounts).toEqual([expect.objectContaining({ userId: actor, sameMailboxAccounts: 1 })]);
      expect(JSON.stringify(context)).not.toMatch(/@|samlee/);
    });

    it('lists the other signups from a burst IP inside its window, with their accounts', async () => {
      const ip = '203.0.113.7';
      const actor = await insertUser({ signupMeta: { ip }, createdAt: at('2026-10-01T00:00:00Z') });
      const peer = await insertUser({ signupMeta: { ip }, createdAt: at('2026-09-30T23:00:00Z') });
      await insertUser({ signupMeta: { ip }, createdAt: at('2026-09-29T00:00:00Z') });
      await insertUser({ signupMeta: { ip: '198.51.100.1' }, createdAt: at('2026-09-30T23:30:00Z') });
      const id = await shadowDetectionRepository.record(detection({ userIds: [actor], windowMinutes: 180 }));

      const context = await shadowDetectionRepository.listContext([(await shadowDetectionRepository.findById(id))!]);

      expect(context.burstPeers).toEqual([{ detectionId: id, userIds: [peer], truncated: false }]);
      expect(context.accounts.map(account => account.userId)).toEqual([actor, peer]);
    });

    it('names the reviewers of the listed detections, falling back from name to username to email', async () => {
      const named = await insertUser({ name: 'Test Admin' });
      const emailOnly = await insertUser({ email: 'reviewer@example.test' });
      const gone = new Types.ObjectId().toString();
      const id = await shadowDetectionRepository.record(detection());
      for (const [revision, reviewerId] of [named, emailOnly, gone].entries()) {
        await shadowDetectionRepository.addVerdict({
          id,
          expectedRevision: revision,
          verdict: 'insufficient_evidence',
          reason: 'Not enough data to decide',
          reviewerId,
        });
      }

      const { reviewers } = await shadowDetectionRepository.listContext([
        (await shadowDetectionRepository.findById(id))!,
      ]);

      expect(reviewers).toEqual([
        { userId: named, name: 'Test Admin' },
        { userId: emailOnly, name: 'reviewer@example.test' },
        { userId: gone, name: null },
      ]);
    });
  });

  describe('bulk verdicts', () => {
    it('appends the verdict to each record and reports conflicts and missing ids apart', async () => {
      const [fresh, stale] = await Promise.all([
        shadowDetectionRepository.record(detection()),
        shadowDetectionRepository.record(detection()),
      ]);
      await grade(stale, 0, 'confirmed_abuse');
      const gone = new Types.ObjectId().toString();

      const result = await shadowDetectionRepository.addVerdicts({
        items: [
          { id: fresh, expectedRevision: 0 },
          { id: stale, expectedRevision: 0 },
          { id: gone, expectedRevision: 0 },
        ],
        verdict: 'insufficient_evidence',
        reason: 'Two signups from one residential IP',
        reviewerId: 'admin2',
        onError: vi.fn(),
      });

      expect(result.graded.map(item => item.id)).toEqual([fresh]);
      expect(result.graded[0]).toMatchObject({ verdict: 'insufficient_evidence', revision: 1 });
      expect(result.graded[0]?.verdicts).toEqual([expect.objectContaining({ reviewerId: 'admin2', source: 'review' })]);
      expect(result.conflicts.map(item => [item.id, item.verdict])).toEqual([[stale, 'confirmed_abuse']]);
      expect(result.missing).toEqual([gone]);
    });
  });

  describe('bulk verdicts with a failing write', () => {
    it('grades the other records and lists the failed id', async () => {
      const [a, b, c] = await Promise.all([
        shadowDetectionRepository.record(detection()),
        shadowDetectionRepository.record(detection()),
        shadowDetectionRepository.record(detection()),
      ]);
      const original = shadowDetectionRepository.addVerdict.bind(shadowDetectionRepository);
      const spy = vi.spyOn(shadowDetectionRepository, 'addVerdict').mockImplementation(async input => {
        if (input.id === b) throw new Error('write failed');
        return original(input);
      });

      const onError = vi.fn();

      const result = await shadowDetectionRepository.addVerdicts({
        items: [a, b, c].map(id => ({ id, expectedRevision: 0 })),
        verdict: 'insufficient_evidence',
        reason: 'Two signups from one residential IP',
        reviewerId: 'admin2',
        onError,
      });
      spy.mockRestore();

      expect(result.graded.map(item => item.id)).toEqual([a, c]);
      expect(result.failed).toEqual([b]);
      expect(onError).toHaveBeenCalledExactlyOnceWith(b, expect.objectContaining({ message: 'write failed' }));
    });
  });

  describe('bulk batch grades', () => {
    const BATCH = 'batch-1';
    const gradeBatch = (items: { id: string; expectedRevision: number }[], batchId = BATCH, userIds = ['u1']) =>
      shadowDetectionRepository.gradeForBulkBatch({
        items,
        userIds,
        reason: 'Suspended the cohort',
        reviewerId: 'admin1',
        batchId,
        onError: vi.fn(),
      });

    it('grades confirmed_abuse stamped with the batch, reporting conflicts and skipping confirmed records', async () => {
      const [fresh, stale, confirmed] = await Promise.all([
        shadowDetectionRepository.record(detection()),
        shadowDetectionRepository.record(detection()),
        shadowDetectionRepository.record(detection()),
      ]);
      await grade(stale, 0, 'legitimate_human');
      await grade(confirmed, 0, 'confirmed_abuse');
      const gone = new Types.ObjectId().toString();

      const result = await gradeBatch([
        { id: fresh, expectedRevision: 0 },
        { id: stale, expectedRevision: 0 },
        { id: confirmed, expectedRevision: 1 },
        { id: gone, expectedRevision: 0 },
      ]);

      expect(result.graded.map(item => item.id)).toEqual([fresh]);
      expect(result.graded[0]).toMatchObject({ verdict: 'confirmed_abuse', revision: 1 });
      expect(result.graded[0]?.verdicts).toEqual([
        expect.objectContaining({ verdict: 'confirmed_abuse', source: 'review', batchId: BATCH, reviewerId: 'admin1' }),
      ]);
      expect(result.conflicts.map(item => [item.id, item.verdict])).toEqual([[stale, 'legitimate_human']]);
      expect(result.alreadyConfirmed).toEqual([confirmed]);
      expect(result.missing).toEqual([gone]);
      const untouched = await ShadowDetectionModel.findById(confirmed).lean();
      expect(untouched?.revision).toBe(1);
    });

    it('leaves a record naming none of the batch accounts ungraded and lists it as unrelated', async () => {
      const [named, other] = await Promise.all([
        shadowDetectionRepository.record(detection({ userIds: ['u1', 'u2'] })),
        shadowDetectionRepository.record(detection({ userIds: ['u3'] })),
      ]);

      const result = await gradeBatch(
        [
          { id: named, expectedRevision: 0 },
          { id: other, expectedRevision: 0 },
        ],
        BATCH,
        ['u2']
      );

      expect(result.graded.map(item => item.id)).toEqual([named]);
      expect(result.unrelated).toEqual([other]);
      const untouched = await ShadowDetectionModel.findById(other).lean();
      expect(untouched).toMatchObject({ verdict: null, revision: 0 });
    });

    it('reverts only records whose latest entry is the batch grade, restoring the verdict before it', async () => {
      const [ungraded, previouslyLegit, regraded, otherBatch] = await Promise.all([
        shadowDetectionRepository.record(detection()),
        shadowDetectionRepository.record(detection()),
        shadowDetectionRepository.record(detection()),
        shadowDetectionRepository.record(detection()),
      ]);
      await grade(previouslyLegit, 0, 'legitimate_human');
      await gradeBatch([
        { id: ungraded, expectedRevision: 0 },
        { id: previouslyLegit, expectedRevision: 1 },
        { id: regraded, expectedRevision: 0 },
      ]);
      await gradeBatch([{ id: otherBatch, expectedRevision: 0 }], 'batch-2');
      // A reviewer graded this record again after the batch; that later verdict stays.
      await shadowDetectionRepository.addVerdict({
        id: regraded,
        expectedRevision: 1,
        verdict: 'confirmed_abuse',
        reason: 'Reviewed again',
        reviewerId: 'admin2',
      });

      const { reverted, raced } = await shadowDetectionRepository.revertBatchGrades(BATCH);

      expect(raced).toEqual([]);
      expect(Object.fromEntries(reverted.map(item => [item.id, [item.verdict, item.verdicts.length]]))).toEqual({
        [ungraded]: [null, 0],
        [previouslyLegit]: ['legitimate_human', 1],
      });
      const [regradedDoc, otherDoc] = await Promise.all([
        ShadowDetectionModel.findById(regraded).lean(),
        ShadowDetectionModel.findById(otherBatch).lean(),
      ]);
      expect(regradedDoc?.verdicts.map(entry => entry.reviewerId)).toEqual(['admin1', 'admin2']);
      expect(regradedDoc?.verdict).toBe('confirmed_abuse');
      expect(otherDoc?.verdicts.map(entry => entry.batchId)).toEqual(['batch-2']);
    });

    it('retries a revert that lost a race to a concurrent revision bump', async () => {
      const id = await shadowDetectionRepository.record(detection());
      await gradeBatch([{ id, expectedRevision: 0 }]);
      // The candidate is read at revision 1, then another writer bumps the revision before the conditional write.
      const stale = await ShadowDetectionModel.find({ _id: id }).lean();
      await ShadowDetectionModel.updateOne({ _id: id }, { $inc: { revision: 1 } });
      vi.spyOn(ShadowDetectionModel, 'find').mockReturnValueOnce({ lean: async () => stale } as never);

      const { reverted, raced } = await shadowDetectionRepository.revertBatchGrades(BATCH);

      expect(raced).toEqual([]);
      expect(reverted.map(item => [item.id, item.verdict, item.revision])).toEqual([[id, null, 3]]);
    });
  });

  describe('automation verdicts', () => {
    const automate = (id: string, expectedRevision = 0) =>
      shadowDetectionRepository.addAutomationVerdict({
        id,
        expectedRevision,
        verdict: 'insufficient_evidence',
        reason: 'Stale',
      });

    it('grades an ungraded record as automation', async () => {
      const id = await shadowDetectionRepository.record(detection());
      const graded = await automate(id);
      expect(graded).toMatchObject({ verdict: 'insufficient_evidence', revision: 1 });
      expect(graded?.verdicts).toEqual([
        expect.objectContaining({ reviewerId: 'automation', source: 'automation', reason: 'Stale' }),
      ]);
    });

    it('never replaces a verdict given in between, nor writes at a stale revision', async () => {
      const [graded, moved] = await Promise.all([
        shadowDetectionRepository.record(detection()),
        shadowDetectionRepository.record(detection()),
      ]);
      await grade(graded, 0, 'confirmed_abuse');
      await ShadowDetectionModel.updateOne({ _id: moved }, { $inc: { revision: 1 } });

      expect(await automate(graded, 1)).toBeNull();
      expect(await automate(moved, 0)).toBeNull();
      expect((await shadowDetectionRepository.findById(graded))?.verdict).toBe('confirmed_abuse');
      expect((await shadowDetectionRepository.findById(moved))?.verdict).toBeNull();
    });

    it('counts automation verdicts apart from reviewer verdicts and filters them', async () => {
      const [automated, reviewed, regraded] = await Promise.all([
        shadowDetectionRepository.record(detection()),
        shadowDetectionRepository.record(detection()),
        shadowDetectionRepository.record(detection()),
      ]);
      await automate(automated);
      await shadowDetectionRepository.addVerdict({
        id: reviewed,
        expectedRevision: 0,
        verdict: 'insufficient_evidence',
        reason: 'Could not tell',
        reviewerId: 'admin1',
      });
      await automate(regraded);
      await grade(regraded, 1, 'confirmed_abuse');

      await expect(shadowDetectionRepository.summarize()).resolves.toEqual([
        expect.objectContaining({ recorded: 3, insufficientEvidence: 1, confirmedAbuse: 1, automated: 1 }),
      ]);
      const listed = await shadowDetectionRepository.list({ verdict: 'automated', limit: 10 });
      expect(listed.data.map(item => item.id)).toEqual([automated]);
    });

    it('lists ungraded records of one detector detected before a date, oldest first', async () => {
      const [older, newer] = await Promise.all([
        shadowDetectionRepository.record(detection({ detectedAt: new Date('2026-09-01T00:00:00Z') })),
        shadowDetectionRepository.record(detection({ detectedAt: new Date('2026-09-02T00:00:00Z') })),
        shadowDetectionRepository.record(detection({ detectedAt: new Date('2026-10-05T00:00:00Z') })),
        shadowDetectionRepository.record(
          detection({ detector: 'youngAccountSpend', detectedAt: new Date('2026-09-01T00:00:00Z') })
        ),
      ]);
      const graded = await shadowDetectionRepository.record(
        detection({ detectedAt: new Date('2026-08-01T00:00:00Z') })
      );
      await grade(graded, 0, 'confirmed_abuse');

      const stale = await shadowDetectionRepository.listUngradedBefore({
        detector: 'signupNetworkBurst',
        before: new Date('2026-10-01T00:00:00Z'),
        limit: 10,
      });
      expect(stale.map(item => item.id)).toEqual([older, newer]);
    });

    it('pages ungraded records by (detectedAt, id) after a cursor, ties included', async () => {
      const tiedAt = new Date('2026-09-01T00:00:00Z');
      const ids = [];
      for (const detectedAt of [tiedAt, tiedAt, new Date('2026-09-02T00:00:00Z')]) {
        ids.push(await shadowDetectionRepository.record(detection({ detectedAt })));
      }
      const query = { detector: 'signupNetworkBurst' as const, before: new Date('2026-10-01T00:00:00Z'), limit: 1 };

      const pages = [];
      let after: { detectedAt: Date; id: string } | undefined;
      for (let page = await shadowDetectionRepository.listUngradedBefore(query); page.length > 0;) {
        pages.push(page.map(item => item.id));
        after = { detectedAt: page[0].detectedAt, id: page[0].id };
        page = await shadowDetectionRepository.listUngradedBefore({ ...query, after });
      }

      expect(pages).toEqual([[ids[0]], [ids[1]], [ids[2]]]);
    });

    it('finds the users another detector has flagged', async () => {
      await Promise.all([
        shadowDetectionRepository.record(detection({ userIds: ['u1', 'u2'] })),
        shadowDetectionRepository.record(detection({ detector: 'youngAccountSpend', userIds: ['u2', 'u9'] })),
      ]);
      const flagged = await shadowDetectionRepository.findUsersFlaggedByOtherDetectors(
        ['u1', 'u2'],
        'signupNetworkBurst'
      );
      expect([...flagged]).toEqual(['u2']);
    });
  });

  describe('findLinkDetectors', () => {
    const SIGNED_UP = new Date('2026-10-01T00:00:00Z');
    const minutesAfter = (minutes: number) => new Date(SIGNED_UP.getTime() + minutes * 60_000);
    const links = (signupIp: string | null = '203.0.113.7') =>
      shadowDetectionRepository.findLinkDetectors({ userId: 'u1', signupIp, signedUpAt: SIGNED_UP });
    const campaign = (membership: 'direct' | 'transitive', others: { userId: string; membership: string }[] = []) =>
      ShadowDetectionModel.collection.insertOne({
        ...detection({ detector: 'accountCampaign', network: null }),
        // Only the fields the lookup reads.
        group: { members: [{ userId: 'u1', membership }, ...others] },
        verdict: null,
        verdicts: [],
        revision: 0,
      } as never);

    it.each(['signupNetworkBurst', 'signupIpLinkedToBlocked', 'deviceLinkedToBlocked'] as const)(
      'finds a %s record naming the user',
      async detector => {
        await shadowDetectionRepository.record(detection({ detector, network: null }));
        await expect(links()).resolves.toEqual([detector]);
      }
    );

    it('finds a campaign only when the user is a direct member', async () => {
      await campaign('transitive', [{ userId: 'u2', membership: 'direct' }]);
      await expect(links()).resolves.toEqual([]);
      await campaign('direct');
      await expect(links()).resolves.toEqual(['accountCampaign']);
    });

    it('finds a burst from the signup IP whose window holds the signup', async () => {
      await shadowDetectionRepository.record(detection({ userIds: ['u2'], detectedAt: minutesAfter(180) }));
      await expect(links()).resolves.toEqual(['signupNetworkBurst']);
      await expect(links('198.51.100.1')).resolves.toEqual([]);
      await expect(links(null)).resolves.toEqual([]);
    });

    it.each([181, -1])('ignores a burst detected %s minutes after the signup', async minutes => {
      await shadowDetectionRepository.record(detection({ userIds: ['u2'], detectedAt: minutesAfter(minutes) }));
      await expect(links()).resolves.toEqual([]);
    });

    it.each([
      ['legitimate_human', []],
      ['legitimate_automation', []],
      ['confirmed_abuse', ['signupNetworkBurst']],
    ] as const)('reads a record graded %s as links %j', async (verdict, expected) => {
      await grade(await shadowDetectionRepository.record(detection()), 0, verdict);
      await expect(links()).resolves.toEqual(expected);
    });

    it('ignores detectors that are not account links', async () => {
      await shadowDetectionRepository.record(detection({ detector: 'completionSynchrony' }));
      await shadowDetectionRepository.record(detection({ detector: 'apiProbe' }));
      await expect(links()).resolves.toEqual([]);
    });
  });
});
