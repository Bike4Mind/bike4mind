import { beforeEach, describe, expect, it } from 'vitest';
import { Types } from 'mongoose';
import { setupMongoTest } from '../../../__test__/utils';
import { User } from '../../auth/UserModel';
import { AdminAuditLogModel } from '../admin/AdminAuditLogModel';
import {
  ShadowDetectionModel,
  shadowDetectionRepository,
  type RecordShadowDetectionInput,
} from './ShadowDetectionModel';

const detection = (userIds: string[]): RecordShadowDetectionInput => ({
  detector: 'signupNetworkBurst',
  policyVersion: 1,
  wouldAction: 'contain',
  summary: '3 self-serve signups from one IP in 180 minutes',
  userIds,
  network: { ip: '203.0.113.7', asn: 64500, asnOrg: 'Example Cloud', country: 'US', hosting: true },
  signals: [{ key: 'ipSignups', label: 'Signups from this IP', observed: 3, threshold: 1 }],
  windowMinutes: 180,
  group: null,
  payment: null,
  detectedAt: new Date('2026-10-01T00:00:00Z'),
});

const createUser = async (fields: { isBanned?: boolean; suspensionReasonCategory?: string | null }) => {
  const _id = new Types.ObjectId();
  await User.collection.insertOne({
    _id,
    username: `user-${_id}`,
    email: `${_id}@example.com`,
    isBanned: false,
    suspensionReasonCategory: null,
    ...fields,
  });
  return _id.toString();
};

const auditSuspension = (userId: string, reason: string, adminId = 'admin1') =>
  AdminAuditLogModel.collection.insertOne({
    occurredAt: new Date(),
    action: 'user.suspended',
    category: 'status',
    severity: 'notice',
    actor: { kind: 'user', scope: 'platform', userId: adminId, name: 'Admin', wasAdmin: true },
    target: { kind: 'user', id: userId, displayName: userId },
    summary: 'suspended the account',
    reason,
    context: { source: 'admin_ui' },
  });

const recordedItem = async (userIds: string[]) => {
  const id = await shadowDetectionRepository.record(detection(userIds));
  const { data } = await shadowDetectionRepository.list({ limit: 10 });
  const item = data.find(row => row.id === id);
  if (!item) throw new Error('recorded detection not listed');
  return item;
};

describe('shadowDetectionRepository grading on record', () => {
  setupMongoTest();

  beforeEach(async () => {
    await ShadowDetectionModel.deleteMany({});
    await User.deleteMany({});
    await AdminAuditLogModel.collection.deleteMany({});
  });

  describe('abuse reason on the suspend audit entry', () => {
    it('grades a record on an account suspended with an abuse reason', async () => {
      const userId = await createUser({ isBanned: true });
      await auditSuspension(userId, 'Terms violation: farming free credits');

      const item = await recordedItem([userId]);

      expect(item).toMatchObject({ verdict: 'confirmed_abuse', revision: 1 });
      expect(item.verdicts).toEqual([
        expect.objectContaining({
          verdict: 'confirmed_abuse',
          reason: 'Account suspended: Terms violation: farming free credits',
          reviewerId: 'admin1',
          source: 'suspension',
          accountId: userId,
        }),
      ]);
    });

    it('leaves a record on an account suspended for another reason ungraded', async () => {
      const userId = await createUser({ isBanned: true });
      await auditSuspension(userId, 'Requested by the account owner');

      expect(await recordedItem([userId])).toMatchObject({ verdict: null, verdicts: [], revision: 0 });
    });

    it('leaves a record on an active account ungraded even with an old abuse suspension', async () => {
      const userId = await createUser({ isBanned: false });
      await auditSuspension(userId, 'Payment fraud');

      expect(await recordedItem([userId])).toMatchObject({ verdict: null, verdicts: [], revision: 0 });
    });
  });

  describe('abuse category on the account', () => {
    it('grades a record on an account suspended with an abuse category', async () => {
      const userId = await createUser({ isBanned: true, suspensionReasonCategory: 'automated_misuse' });

      const item = await recordedItem([userId]);

      expect(item).toMatchObject({ verdict: 'confirmed_abuse', revision: 1 });
      expect(item.verdicts[0]).toMatchObject({
        reason: 'Account suspended: automated_misuse',
        reviewerId: 'automation',
        source: 'suspension',
        accountId: userId,
      });
    });

    it('leaves a record on an account suspended with a non-abuse category ungraded', async () => {
      const userId = await createUser({ isBanned: true, suspensionReasonCategory: 'prohibited_content' });

      expect(await recordedItem([userId])).toMatchObject({ verdict: null, verdicts: [] });
    });

    it('leaves a record on an active account with a stale abuse category ungraded', async () => {
      const userId = await createUser({ isBanned: false, suspensionReasonCategory: 'multiple_accounts' });

      expect(await recordedItem([userId])).toMatchObject({ verdict: null, verdicts: [] });
    });
  });

  it('grades a multi-account record when any named account is suspended for abuse', async () => {
    const active = await createUser({});
    const suspended = await createUser({ isBanned: true, suspensionReasonCategory: 'multiple_accounts' });

    expect(await recordedItem([active, suspended])).toMatchObject({ verdict: 'confirmed_abuse' });
  });

  it('counts an auto-graded record as a confirmed, non-automated grade in the detector summary', async () => {
    const userId = await createUser({ isBanned: true, suspensionReasonCategory: 'automated_misuse' });
    await recordedItem([userId]);

    await expect(shadowDetectionRepository.summarize()).resolves.toEqual([
      expect.objectContaining({ recorded: 1, confirmedAbuse: 1, automated: 0 }),
    ]);
  });
});

describe('shadowDetectionRepository summary of a detector measured with no action', () => {
  setupMongoTest();

  const fastKey = (userIds: string[]): RecordShadowDetectionInput => ({
    ...detection(userIds),
    detector: 'fastKeyFarming',
    wouldAction: 'none',
    summary: 'Turned on 2FA and minted an API key soon after signup',
    network: null,
    signals: [],
    windowMinutes: null,
  });

  it('counts grades written by both suspension paths as graded, conclusive verdicts', async () => {
    const suspended = await createUser({ isBanned: true, suspensionReasonCategory: 'automated_misuse' });
    const active = await createUser({});
    await shadowDetectionRepository.record(fastKey([suspended]));
    await shadowDetectionRepository.record(fastKey([active]));
    await shadowDetectionRepository.record(fastKey([await createUser({})]));
    await User.collection.updateOne({ _id: new Types.ObjectId(active) }, { $set: { isBanned: true } });
    await shadowDetectionRepository.gradeForSuspension({
      userId: active,
      reason: 'Abuse / automated signups',
      reviewerId: 'admin1',
    });

    await expect(shadowDetectionRepository.summarize()).resolves.toEqual([
      {
        detector: 'fastKeyFarming',
        policyVersion: 1,
        recorded: 3,
        unreviewed: 1,
        noAction: 0,
        confirmedAbuse: 2,
        legitimateHuman: 0,
        legitimateAutomation: 0,
        insufficientEvidence: 0,
        automated: 0,
      },
    ]);
  });

  it('counts each policy version by its own verdicts only', async () => {
    const [first, second] = [await createUser({}), await createUser({})];
    const v1 = await shadowDetectionRepository.record({ ...fastKey([first]), policyVersion: 1 });
    const v2 = await shadowDetectionRepository.record({ ...fastKey([second]), policyVersion: 2 });
    const review = { expectedRevision: 0, reason: 'Checked the account', reviewerId: 'admin1' };
    await shadowDetectionRepository.addVerdict({ ...review, id: v1, verdict: 'legitimate_human' });
    await shadowDetectionRepository.addVerdict({ ...review, id: v2, verdict: 'confirmed_abuse' });

    await expect(shadowDetectionRepository.summarize()).resolves.toEqual([
      expect.objectContaining({ policyVersion: 2, recorded: 1, confirmedAbuse: 1, legitimateHuman: 0 }),
      expect.objectContaining({ policyVersion: 1, recorded: 1, confirmedAbuse: 0, legitimateHuman: 1 }),
    ]);
  });

  it('still lists a no-action record of another detector without counting its verdict', async () => {
    const suspended = await createUser({ isBanned: true, suspensionReasonCategory: 'automated_misuse' });
    await shadowDetectionRepository.record({ ...detection([suspended]), wouldAction: 'none' });

    await expect(shadowDetectionRepository.summarize()).resolves.toEqual([
      expect.objectContaining({ detector: 'signupNetworkBurst', recorded: 1, noAction: 1, confirmedAbuse: 0 }),
    ]);
  });
});
