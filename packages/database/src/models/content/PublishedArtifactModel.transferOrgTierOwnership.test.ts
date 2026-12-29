import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer } from '../../__test__/createMongoServer';
import { PublishedArtifact, publishedArtifactRepository } from './PublishedArtifactModel';
import { teamListedFilter, UNLISTED_FROM_EXPLORE } from './exploreListedFilter';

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
const makeArtifact = (over: Record<string, unknown>) => {
  seq += 1;
  return PublishedArtifact.create({
    publicId: `pub-${seq}`,
    slug: `slug-${seq}`,
    title: 'T',
    visibility: 'organization',
    source: { kind: 'bundle' },
    ...over,
  });
};

describe('publishedArtifactRepository.transferOrgTierOwnership', () => {
  it("moves only the member's pages in that organization's namespace, deleted ones included", async () => {
    const live = await makeArtifact({ tier: 'organization', scopeId: 'org1', ownerId: 'leaver' });
    const deleted = await makeArtifact({
      tier: 'organization',
      scopeId: 'org1',
      ownerId: 'leaver',
      deletedAt: new Date(),
    });
    const otherOrg = await makeArtifact({ tier: 'organization', scopeId: 'org2', ownerId: 'leaver' });
    const personal = await makeArtifact({ tier: 'user', scopeId: 'leaver', ownerId: 'leaver', visibility: 'public' });
    const otherTier = await makeArtifact({ tier: 'project', scopeId: 'org1', ownerId: 'leaver' });
    const colleague = await makeArtifact({ tier: 'organization', scopeId: 'org1', ownerId: 'stayer' });

    const moved = await publishedArtifactRepository.transferOrgTierOwnership('org1', 'leaver', 'owner');

    expect(moved).toBe(2);
    const ownerOf = async (id: unknown) => (await PublishedArtifact.findById(id).lean())!.ownerId;
    expect(await ownerOf(live._id)).toBe('owner');
    expect(await ownerOf(deleted._id)).toBe('owner');
    expect(await ownerOf(otherOrg._id)).toBe('leaver');
    expect(await ownerOf(personal._id)).toBe('leaver');
    expect(await ownerOf(otherTier._id)).toBe('leaver');
    expect(await ownerOf(colleague._id)).toBe('stayer');
  });

  it('leaves an owner-only page with its owner', async () => {
    const page = await makeArtifact({
      tier: 'organization',
      scopeId: 'org1',
      ownerId: 'leaver',
      visibility: 'private',
      ownerOnly: true,
    });

    expect(await publishedArtifactRepository.transferOrgTierOwnership('org1', 'leaver', 'owner')).toBe(0);
    expect((await PublishedArtifact.findById(page._id).lean())!.ownerId).toBe('leaver');
  });

  it('takes a moved page out of Explore and leaves the others listed', async () => {
    const listed = { visibility: 'public', listedInExplore: true, exploreAudience: 'everyone' };
    const moved = await makeArtifact({ tier: 'organization', scopeId: 'org1', ownerId: 'leaver', ...listed });
    const personal = await makeArtifact({ tier: 'user', scopeId: 'leaver', ownerId: 'leaver', ...listed });

    await publishedArtifactRepository.transferOrgTierOwnership('org1', 'leaver', 'owner');

    expect(await PublishedArtifact.findById(moved._id).lean()).toMatchObject(UNLISTED_FROM_EXPLORE);
    expect(await PublishedArtifact.findById(personal._id).lean()).toMatchObject(listed);
  });

  it("keeps a moved page in the team's Explore listing, credited to its new owner", async () => {
    const page = await makeArtifact({ tier: 'organization', scopeId: 'org1', ownerId: 'leaver', listedForTeam: true });

    await publishedArtifactRepository.transferOrgTierOwnership('org1', 'leaver', 'owner');

    const [listed] = await PublishedArtifact.find(teamListedFilter('org1', ['owner'])).lean();
    expect(listed).toMatchObject({ publicId: page.publicId, ownerId: 'owner' });
  });
});
