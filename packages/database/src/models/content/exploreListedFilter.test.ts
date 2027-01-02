import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer } from '../../__test__/createMongoServer';
import { PublishedArtifact } from './PublishedArtifactModel';
import {
  EXPLORE_HIDE_REPORT_COUNT,
  exploreAddableFilter,
  exploreListedFilter,
  explorePublicFilter,
  teamListedFilter,
} from './exploreListedFilter';

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});
afterEach(async () => {
  await mongoose.connection.dropDatabase();
});

let seq = 0;
const make = (slug: string, over: Record<string, unknown> = {}) => {
  seq += 1;
  return PublishedArtifact.create({
    publicId: `pub-${seq}`,
    tier: 'user',
    scopeId: 'owner1',
    slug,
    title: 'T',
    ownerId: 'owner1',
    visibility: 'public',
    listedInExplore: true,
    source: { kind: 'bundle' },
    ...over,
  });
};

const listedSlugs = async () =>
  (await PublishedArtifact.find(exploreListedFilter()).select('slug').lean()).map(page => page.slug).sort();

describe('exploreListedFilter', () => {
  it('defaults a page to unlisted', async () => {
    const page = await make('default', { listedInExplore: undefined });
    expect(page.listedInExplore).toBe(false);
  });

  it('matches only listed, public, ungated, live pages', async () => {
    await make('ok');
    await make('unlisted', { listedInExplore: false });
    await make('private', { visibility: 'private' });
    await make('project', { visibility: 'project' });
    await make('org', { visibility: 'organization' });
    await make('passphrase', { accessGate: { kind: 'passphrase', passphraseHash: 'x' } });
    await make('domain', { accessGate: { kind: 'domain', allowedDomains: ['acme.com'] } });
    await make('deleted', { deletedAt: new Date() });
    await make('taken-down', { moderationStatus: 'taken_down' });

    expect(await listedSlugs()).toEqual(['ok']);
  });

  it('hides a reported page once enough people have reported it', async () => {
    await make('one-report', { moderationStatus: 'reported', reportCount: 1 });
    await make('below', { moderationStatus: 'reported', reportCount: EXPLORE_HIDE_REPORT_COUNT - 1 });
    await make('at', { moderationStatus: 'reported', reportCount: EXPLORE_HIDE_REPORT_COUNT });
    await make('over', { moderationStatus: 'reported', reportCount: EXPLORE_HIDE_REPORT_COUNT + 1 });

    expect(await listedSlugs()).toEqual(['below', 'one-report']);
  });

  it('counts only reports made since staff restored the page', async () => {
    const restoredAt = EXPLORE_HIDE_REPORT_COUNT;
    const restored = (slug: string, newReports: number) =>
      make(slug, {
        moderationStatus: newReports ? 'reported' : 'active',
        reportCount: restoredAt + newReports,
        reviewedReportCount: restoredAt,
      });
    await restored('restored', 0);
    await restored('restored-one-new', 1);
    await restored('restored-enough-new', EXPLORE_HIDE_REPORT_COUNT);

    expect(await listedSlugs()).toEqual(['restored', 'restored-one-new']);
  });

  it('matches a page stored before moderation fields existed', async () => {
    const page = await make('legacy');
    await PublishedArtifact.collection.updateOne(
      { _id: page._id },
      { $unset: { moderationStatus: 1, reportCount: 1, accessGate: 1 } }
    );
    expect(await listedSlugs()).toEqual(['legacy']);
  });
});

describe('exploreAddableFilter', () => {
  it('matches the pages that only the listing choice keeps out of Explore', async () => {
    const unlisted = { listedInExplore: false };
    await make('ok', unlisted);
    await make('listed');
    await make('private', { ...unlisted, visibility: 'private' });
    await make('passphrase', { ...unlisted, accessGate: { kind: 'passphrase', passphraseHash: 'x' } });
    await make('deleted', { ...unlisted, deletedAt: new Date() });
    await make('taken-down', { ...unlisted, moderationStatus: 'taken_down' });
    await make('reported', { ...unlisted, moderationStatus: 'reported', reportCount: EXPLORE_HIDE_REPORT_COUNT });
    const legacy = await make('before-listing-existed', unlisted);
    await PublishedArtifact.collection.updateOne({ _id: legacy._id }, { $unset: { listedInExplore: 1 } });

    const pages = await PublishedArtifact.find(exploreAddableFilter()).select('slug').lean();
    expect(pages.map(page => page.slug).sort()).toEqual(['before-listing-existed', 'ok']);
  });
});

describe('explorePublicFilter', () => {
  const publicSlugs = async () =>
    (await PublishedArtifact.find(explorePublicFilter()).select('slug').lean()).map(page => page.slug).sort();

  it('matches only pages whose owner chose everyone', async () => {
    await make('everyone', { exploreAudience: 'everyone' });
    await make('members', { exploreAudience: 'members' });
    await make('listed-before-the-choice');

    expect((await PublishedArtifact.findOne({ slug: 'listed-before-the-choice' }).lean())!).not.toHaveProperty(
      'exploreAudience'
    );
    expect(await publicSlugs()).toEqual(['everyone']);
  });

  it('never matches a page Explore does not list, whatever its audience says', async () => {
    const everyone = { exploreAudience: 'everyone' };
    await make('unlisted', { ...everyone, listedInExplore: false });
    await make('private', { ...everyone, visibility: 'private' });
    await make('organization', { ...everyone, visibility: 'organization' });
    await make('passphrase', { ...everyone, accessGate: { kind: 'passphrase', passphraseHash: 'x' } });
    await make('taken-down', { ...everyone, moderationStatus: 'taken_down' });
    await make('reported', { ...everyone, moderationStatus: 'reported', reportCount: EXPLORE_HIDE_REPORT_COUNT });
    await make('deleted', { ...everyone, deletedAt: new Date() });

    expect(await publicSlugs()).toEqual([]);
  });
});

describe('teamListedFilter', () => {
  const teamPage = {
    tier: 'organization',
    scopeId: 'org1',
    visibility: 'organization',
    listedInExplore: false,
    listedForTeam: true,
  };
  const teamSlugs = async (organizationId = 'org1', memberIds: string[] = []) =>
    (await PublishedArtifact.find(teamListedFilter(organizationId, memberIds)).select('slug').lean())
      .map(page => page.slug)
      .sort();

  it('defaults a page to not listed for the team', async () => {
    expect((await make('default')).listedForTeam).toBe(false);
  });

  it("matches only that team's own listed, live pages", async () => {
    await make('ok', teamPage);
    await make('unlisted', { ...teamPage, listedForTeam: false });
    await make('other-team', { ...teamPage, scopeId: 'org2' });
    await make('private', { ...teamPage, visibility: 'private' });
    await make('public', { ...teamPage, visibility: 'public', listedInExplore: true });
    await make('personal', { ...teamPage, tier: 'user' });
    await make('deleted', { ...teamPage, deletedAt: new Date() });

    expect(await teamSlugs()).toEqual(['ok']);
    expect(await teamSlugs('org2')).toEqual(['other-team']);
  });

  it("adds the public personal pages the team's current members show it, gated or not", async () => {
    const page = { ownerId: 'mate', visibility: 'public', listedForTeam: true, teamOrganizationId: 'org1' };
    await make('open', page);
    await make('gated', { ...page, accessGate: { kind: 'passphrase', passphraseHash: 'x' } });
    await make('former-member', { ...page, ownerId: 'gone' });
    await make('other-team', { ...page, teamOrganizationId: 'org2' });
    await make('off', { ...page, listedForTeam: false });
    await make('private', { ...page, visibility: 'private' });
    await make('project', { ...page, tier: 'project' });

    expect(await teamSlugs('org1', ['mate'])).toEqual(['gated', 'open']);
    expect(await teamSlugs('org1', [])).toEqual([]);
  });

  it('lists a gated page, since members open it without the gate', async () => {
    await make('passphrase', { ...teamPage, accessGate: { kind: 'passphrase', passphraseHash: 'x' } });
    expect(await teamSlugs()).toEqual(['passphrase']);
  });

  it('hides taken-down and heavily reported pages as the public listing does', async () => {
    await make('taken-down', { ...teamPage, moderationStatus: 'taken_down' });
    await make('reported', { ...teamPage, moderationStatus: 'reported', reportCount: EXPLORE_HIDE_REPORT_COUNT });
    await make('one-report', { ...teamPage, moderationStatus: 'reported', reportCount: 1 });
    expect(await teamSlugs()).toEqual(['one-report']);
  });

  it('never overlaps the public listings, even with every flag set', async () => {
    await make('both', { ...teamPage, listedInExplore: true, exploreAudience: 'everyone' });
    expect(await listedSlugs()).toEqual([]);
    expect(await PublishedArtifact.countDocuments(explorePublicFilter())).toBe(0);
    expect(await teamSlugs()).toEqual(['both']);
  });

  it('is served by the partial team index', async () => {
    await PublishedArtifact.syncIndexes();
    await make('ok', teamPage);
    const explained = (await PublishedArtifact.find(teamListedFilter('org1', ['owner-a']))
      .sort({ publishedAt: -1, publicId: 1 })
      .explain()) as unknown as { queryPlanner: { winningPlan: unknown } };
    const plan = JSON.stringify(explained.queryPlanner.winningPlan);
    expect(plan).toContain('scopeId_1_publishedAt_-1_publicId_1');
    expect(plan).toContain('teamOrganizationId_1_publishedAt_-1_publicId_1');
    expect(plan).not.toContain('"stage":"SORT"');
  });
});
