import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer } from '../../__test__/createMongoServer';
import { PublishedArtifact } from './PublishedArtifactModel';
import { EXPLORE_HIDE_REPORT_COUNT, exploreListedFilter } from './exploreListedFilter';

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
