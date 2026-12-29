import { beforeEach, describe, expect, it } from 'vitest';
import { Types } from 'mongoose';
import type { AccountCampaignGroup, AccountCampaignMembership } from '@bike4mind/common';
import { setupMongoTest } from '../../../__test__/utils';
import { User } from '../../auth/UserModel';
import { DetectionKeepActiveModel, detectionKeepActiveRepository } from './DetectionKeepActiveModel';
import {
  ShadowDetectionModel,
  shadowDetectionRepository,
  type RecordShadowDetectionInput,
} from './ShadowDetectionModel';

const NOW = new Date('2026-12-20T00:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY_MS);

type Member = { userId: string; membership: AccountCampaignMembership };
const direct = (...userIds: string[]): Member[] => userIds.map(userId => ({ userId, membership: 'direct' }));

function group(members: Member[], observedAt: Date): AccountCampaignGroup {
  const directCount = members.filter(member => member.membership === 'direct').length;
  return {
    policyVersion: 1,
    window: { from: new Date(observedAt.getTime() - 3 * DAY_MS), to: observedAt },
    firstObservedAt: observedAt,
    lastObservedAt: observedAt,
    members: members.map(member => ({ ...member, linkCount: 2, signedUpAt: observedAt })),
    links: [],
    evidence: [],
    ignored: [],
    unknown: { fingerprint: 0, network: 0 },
    truncated: false,
    totals: { direct: directCount, transitive: members.length - directCount, links: 2 },
  };
}

const campaign = (members: Member[], detectedAt = daysAgo(1)): RecordShadowDetectionInput => ({
  detector: 'accountCampaign',
  policyVersion: 1,
  wouldAction: 'contain',
  summary: 'linked accounts',
  userIds: members.map(member => member.userId),
  network: null,
  signals: [],
  windowMinutes: 72 * 60,
  group: group(members, detectedAt),
  payment: null,
  detectedAt,
});

const burst = (userIds: string[], detectedAt = daysAgo(1)): RecordShadowDetectionInput => ({
  ...campaign([], detectedAt),
  detector: 'signupNetworkBurst',
  summary: 'signups from one network',
  userIds,
  group: null,
});

const createUser = async (fields: Record<string, unknown> = {}) => {
  const _id = new Types.ObjectId();
  await User.collection.insertOne({
    _id,
    username: `user-${_id}`,
    email: `${_id}@example.com`,
    isBanned: false,
    deletedAt: null,
    ...fields,
  });
  return _id.toString();
};
const createSuspended = () => createUser({ isBanned: true, suspensionReasonCategory: 'multiple_accounts' });

const idOf = async (summary: string) => {
  const doc = await ShadowDetectionModel.findOne({ summary }).lean();
  if (!doc) throw new Error(`no detection "${summary}"`);
  return doc._id.toString();
};
const confirm = async (summary: string) => {
  const id = await idOf(summary);
  await shadowDetectionRepository.addVerdict({
    id,
    expectedRevision: 0,
    verdict: 'confirmed_abuse',
    reason: 'reviewed',
    reviewerId: new Types.ObjectId().toString(),
  });
  return id;
};

const stillActive = () => shadowDetectionRepository.findConfirmedStillActive(NOW);

describe('shadowDetectionRepository still-active accounts', () => {
  setupMongoTest();

  beforeEach(async () => {
    await Promise.all([
      ShadowDetectionModel.deleteMany({}),
      DetectionKeepActiveModel.deleteMany({}),
      User.collection.deleteMany({}),
    ]);
  });

  it('returns the active members of a campaign confirmed at record time because one member was suspended', async () => {
    const [suspended, first, second] = [await createSuspended(), await createUser(), await createUser()];
    await shadowDetectionRepository.recordCampaignGroup(campaign(direct(suspended, first, second)));
    const detectionId = await idOf('linked accounts');

    const result = await stillActive();

    expect(new Set(result.userIds)).toEqual(new Set([first, second]));
    expect(result.cases).toEqual([{ detectionId, detector: 'accountCampaign', userIds: [first, second] }]);
    const listed = await shadowDetectionRepository.listSuspensionConfirmedStillActive(daysAgo(2), 10);
    expect(listed.map(item => item.id)).toEqual([detectionId]);
    expect(await shadowDetectionRepository.findStillActiveMembers(listed[0])).toEqual([first, second]);
  });

  it('returns every account when all of an admin-confirmed case are active, but not to the sweep', async () => {
    const users = [await createUser(), await createUser()];
    await shadowDetectionRepository.record(burst(users));
    await confirm('signups from one network');

    expect(new Set((await stillActive()).userIds)).toEqual(new Set(users));
    expect(await shadowDetectionRepository.listSuspensionConfirmedStillActive(daysAgo(2), 10)).toEqual([]);
  });

  it('returns nothing when every account is suspended or deleted', async () => {
    const users = [await createSuspended(), await createSuspended(), await createUser({ deletedAt: daysAgo(1) })];
    await shadowDetectionRepository.record(burst(users));

    expect(await stillActive()).toEqual({ userIds: [], cases: [], kept: [] });
    expect(await shadowDetectionRepository.listSuspensionConfirmedStillActive(daysAgo(2), 10)).toEqual([]);
  });

  it('finds the suspended accounts among the named ones, leaving out deleted and unknown ones', async () => {
    const [suspended, active] = [await createSuspended(), await createUser()];
    const deleted = await createUser({ isBanned: true, deletedAt: daysAgo(1) });
    const missing = new Types.ObjectId().toString();

    const found = await shadowDetectionRepository.findSuspended([suspended, active, deleted, missing, 'not-an-id']);

    expect(found).toEqual(new Set([suspended]));
    expect(await shadowDetectionRepository.findSuspended([])).toEqual(new Set());
  });

  it('never returns a transitive member', async () => {
    const [suspended, active, transitive] = [await createSuspended(), await createUser(), await createUser()];
    await shadowDetectionRepository.recordCampaignGroup(
      campaign([...direct(suspended, active), { userId: transitive, membership: 'transitive' }])
    );

    expect((await stillActive()).userIds).toEqual([active]);
  });

  it('ignores ungraded detections and ones older than the window', async () => {
    const suspended = await createSuspended();
    await shadowDetectionRepository.record(burst([await createUser()]));
    await shadowDetectionRepository.record(burst([suspended, await createUser()], daysAgo(31)));

    expect((await stillActive()).userIds).toEqual([]);
  });

  it('counts an account in two confirmed cases once', async () => {
    const [suspended, active] = [await createSuspended(), await createUser()];
    await shadowDetectionRepository.recordCampaignGroup(campaign(direct(suspended, active)));
    await shadowDetectionRepository.record(burst([suspended, active], daysAgo(2)));

    const result = await stillActive();
    expect(result.userIds).toEqual([active]);
    expect(result.cases.map(entry => entry.detector)).toEqual(['accountCampaign', 'signupNetworkBurst']);
  });

  it('leaves out an account marked "Keep active" until that is undone', async () => {
    const [suspended, active] = [await createSuspended(), await createUser()];
    const admin = await createUser({ name: 'Sample Admin' });
    await shadowDetectionRepository.recordCampaignGroup(campaign(direct(suspended, active)));

    expect(await detectionKeepActiveRepository.keep(active, admin, NOW)).toBe(true);
    expect(await detectionKeepActiveRepository.keep(active, suspended, NOW)).toBe(false);
    expect(await stillActive()).toEqual({
      userIds: [],
      cases: [],
      kept: [{ userId: active, keptByName: 'Sample Admin', keptAt: NOW }],
    });
    expect(await shadowDetectionRepository.listSuspensionConfirmedStillActive(daysAgo(2), 10)).toEqual([]);

    expect(await detectionKeepActiveRepository.undo(active)).toBe(true);
    expect(await detectionKeepActiveRepository.undo(active)).toBe(false);
    expect((await stillActive()).userIds).toEqual([active]);
  });

  it('gives the sweep only the detections a containment decision can follow', async () => {
    const [suspended, active] = [await createSuspended(), await createUser()];
    await shadowDetectionRepository.record({ ...burst([suspended, active]), wouldAction: 'restrict' });

    expect((await stillActive()).userIds).toEqual([active]);
    expect(await shadowDetectionRepository.listSuspensionConfirmedStillActive(daysAgo(2), 10)).toEqual([]);
  });

  it('forgets a deleted account and unnames a deleted admin', async () => {
    const [first, second, admin] = [await createUser(), await createUser(), await createUser()];
    await detectionKeepActiveRepository.keep(first, admin, NOW);
    await detectionKeepActiveRepository.keep(second, admin, NOW);

    await detectionKeepActiveRepository.removeUser(first);
    await detectionKeepActiveRepository.removeUser(admin);

    expect(await detectionKeepActiveRepository.findByUserIds([first, second])).toEqual([
      { _id: second, keptBy: null, keptAt: NOW },
    ]);
  });
});
