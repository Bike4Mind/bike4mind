import { beforeEach, describe, expect, it } from 'vitest';
import type { ShadowDetectionVerdict } from '@bike4mind/common';
import { setupMongoTest } from '../../../__test__/utils';
import { ShadowDetectionModel, shadowDetectionRepository } from './ShadowDetectionModel';

const NOW = new Date('2026-12-20T00:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY_MS);
const SINCE = daysAgo(30);

const record = async (
  summary: string,
  userIds: string[],
  { detectedAt = daysAgo(1), verdict }: { detectedAt?: Date; verdict?: ShadowDetectionVerdict } = {}
) => {
  await shadowDetectionRepository.record({
    detector: 'signupNetworkBurst',
    policyVersion: 1,
    wouldAction: 'contain',
    summary,
    userIds,
    network: null,
    signals: [],
    windowMinutes: 60,
    group: null,
    payment: null,
    detectedAt,
  });
  const doc = await ShadowDetectionModel.findOne({ summary }).lean();
  if (!doc) throw new Error(`no detection "${summary}"`);
  if (verdict) await ShadowDetectionModel.updateOne({ _id: doc._id }, { $set: { verdict } });
  return doc._id.toString();
};

const find = async (userIds: string[], limit = 10) =>
  (await shadowDetectionRepository.findMultiAccountCases(userIds, { since: SINCE, limit })).map(found => found.id);

describe('shadowDetectionRepository.findMultiAccountCases', () => {
  setupMongoTest();

  beforeEach(async () => {
    await ShadowDetectionModel.deleteMany({});
  });

  it('returns recent cases of two or more accounts that share one with the caller, newest first', async () => {
    const older = await record('older', ['a', 'b'], { detectedAt: daysAgo(20) });
    const newer = await record('newer', ['b', 'c', 'd'], { detectedAt: daysAgo(2) });
    await record('single', ['a']);
    await record('unrelated', ['x', 'y']);
    await record('too old', ['a', 'b'], { detectedAt: daysAgo(31) });

    expect(await find(['a', 'b'])).toEqual([newer, older]);
    expect(await find(['a', 'b'], 1)).toEqual([newer]);
    expect(await find([])).toEqual([]);
  });

  it('returns only the links of a campaign group, and none without a group', async () => {
    const links = [{ userIds: ['a', 'b'], relationships: ['lifecycle'] }];
    const linked = await record('linked', ['a', 'b']);
    const plain = await record('plain', ['a', 'b'], { detectedAt: daysAgo(2) });
    await ShadowDetectionModel.collection.updateOne(
      { summary: 'linked' },
      { $set: { group: { links, members: [{ userId: 'a' }] } } }
    );

    expect(await shadowDetectionRepository.findMultiAccountCases(['a'], { since: SINCE, limit: 10 })).toEqual([
      { id: linked, userIds: ['a', 'b'], detectedAt: daysAgo(1), links },
      { id: plain, userIds: ['a', 'b'], detectedAt: daysAgo(2) },
    ]);
  });

  it('leaves out a case an admin graded legitimate, and keeps every other verdict', async () => {
    await record('human', ['a', 'b'], { verdict: 'legitimate_human' });
    await record('automation', ['a', 'b'], { verdict: 'legitimate_automation' });
    const confirmed = await record('confirmed', ['a', 'b'], { verdict: 'confirmed_abuse', detectedAt: daysAgo(3) });
    const unclear = await record('unclear', ['a', 'b'], { verdict: 'insufficient_evidence', detectedAt: daysAgo(4) });

    expect(await find(['a'])).toEqual([confirmed, unclear]);
  });
});
