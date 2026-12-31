import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../packages/database/src/__test__/createMongoServer';
import {
  EXPLORE_REACTION_TYPES,
  ExplorePublicQuerySchema,
  ExploreQuerySchema,
  type ExploreQuery,
} from '@bike4mind/common';
import { Organization, PublishedArtifact, publishedArtifactRepository } from '@bike4mind/database';

vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getPublishedArtifactsStorage: () => ({ getSignedUrl: async (key: string) => `https://signed.test/${key}` }),
}));
const { assertOutbound } = vi.hoisted(() => ({ assertOutbound: vi.fn(async () => undefined) }));
const exploreSetting = vi.hoisted(() => ({ on: true }));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/middlewares/featureFlag')>()),
  isFeatureEnabled: vi.fn(async (key: string) => key.startsWith('EnableExplore') && exploreSetting.on),
}));
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({ assertOutboundActionAllowed: assertOutbound }));
vi.mock('./publishRateLimit', () => ({ consumePublishAction: vi.fn(async () => ({ refund: async () => undefined })) }));
vi.mock('./organizationPolicy', () => ({ assertPublicationPublicLink: vi.fn(async () => undefined) }));
vi.mock('@bike4mind/server-utils/services/publish/invalidatePublishCdn', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/services/publish/invalidatePublishCdn')>()),
  invalidatePublishCdn: vi.fn(async () => undefined),
}));

import { checkVisibility } from './checkVisibility';
import { addExploreReaction } from './exploreReactions';
import { listExplorePages, listPublicExplorePages } from './listExplorePages';
import { listPublishedPages } from './listPublishedPages';
import { updatePublishedPage, type PublishedPagePatch } from './managePublishedPages';
import { teamShareFields } from './teamShare';
import { viewerTeamId } from './viewerTeam';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let mongoServer: MongoMemoryServer;
beforeAll(async () => {
  mongoServer = await createMongoServer();
  await mongoose.connect(mongoServer.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});
beforeEach(() => {
  exploreSetting.on = true;
});
afterEach(async () => {
  vi.clearAllMocks();
  await mongoose.connection.dropDatabase();
});

const users = () => mongoose.connection.collection('users');
const oid = (id: string) => new Types.ObjectId(id);

async function makeUser(fields: Record<string, unknown> = {}): Promise<string> {
  const _id = new Types.ObjectId();
  await users().insertOne({ _id, name: 'U', ...fields });
  return _id.toHexString();
}
const makeTeam = async (name: string) =>
  String((await Organization.create({ name, userId: await makeUser(), seats: 20 }))._id);
async function join(userId: string, team: string) {
  await Organization.updateOne({ _id: team }, { $push: { users: { userId, permissions: ['read'] } } });
  await setCurrentTeam(userId, team);
}
const setCurrentTeam = (userId: string, team: string | null) =>
  users().updateOne({ _id: oid(userId) }, { $set: { organizationId: team ? oid(team) : null } });
const dropMembership = (userId: string, team: string) =>
  Organization.updateOne({ _id: team }, { $pull: { users: { userId } } });
async function member(team: string, fields: Record<string, unknown> = {}) {
  const id = await makeUser(fields);
  await join(id, team);
  return id;
}

let seq = 0;
async function makePage(ownerId: string, team: string, over: Record<string, unknown> = {}) {
  seq += 1;
  const publicId = `team-page-${seq}`;
  await PublishedArtifact.create({
    publicId,
    tier: 'organization',
    scopeId: team,
    slug: publicId,
    title: `Page ${seq}`,
    ownerId,
    visibility: 'organization',
    listedForTeam: true,
    source: { kind: 'bundle' },
    publishedAt: new Date(Date.now() - seq * 60_000),
    ...over,
  });
  return publicId;
}

/** The user as the next request loads them from the database. */
async function signedIn(userId: string) {
  const row = await users().findOne({ _id: oid(userId) });
  return { id: userId, groups: [], organizationId: row?.organizationId, isAdmin: !!row?.isAdmin };
}
/** What GET /api/explore does for a signed-in viewer. */
async function openTab(viewerId: string, raw: Record<string, string> = { tab: 'team' }) {
  const query = ExploreQuerySchema.parse(raw) as ExploreQuery;
  return listExplorePages({ viewerId, teamId: await viewerTeamId(await signedIn(viewerId)), query });
}
const ids = (result: { items: Array<{ publicId: string }> }) => result.items.map(item => item.publicId);
const stored = async (publicId: string) => (await PublishedArtifact.findOne({ publicId }).lean())!;
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
const patchAs = async (userId: string, publicId: string, patch: PublishedPagePatch, over: object = {}) =>
  updatePublishedPage({ user: { ...(await signedIn(userId)) } as never, logger, publicId, patch, ...over });

describe('who sees team pages', () => {
  it('lists the team newest first, with the team id and no rail', async () => {
    const team = await makeTeam('North');
    const [author, viewer] = [await member(team), await member(team)];
    const newer = await makePage(author, team);
    const older = await makePage(author, team, { reactionCounts: { hot: 9 } });
    await makePage(author, team, { listedForTeam: false });

    const result = await openTab(viewer);

    expect(ids(result)).toEqual([newer, older]);
    expect(result.teamId).toBe(team);
    expect(result).not.toHaveProperty('rail');
    expect(ids(await openTab(viewer, { tab: 'team', lens: 'hot' }))).toEqual([older, newer]);
  });

  it('is empty for an outsider, a member of another team and a platform admin outside the team', async () => {
    const [team, other] = [await makeTeam('North'), await makeTeam('South')];
    await makePage(await member(team), team);
    const outsiders = [await makeUser(), await member(other), await makeUser({ isAdmin: true })];

    for (const viewer of outsiders) expect(ids(await openTab(viewer))).toEqual([]);
  });

  it('is empty when the account still points at a team the viewer is not a member of, admins included', async () => {
    const team = await makeTeam('North');
    await makePage(await member(team), team);
    for (const fields of [{}, { isAdmin: true }]) {
      const viewer = await makeUser(fields);
      await setCurrentTeam(viewer, team);
      const result = await openTab(viewer);
      expect(ids(result)).toEqual([]);
      expect(result).not.toHaveProperty('teamId');
    }
  });

  it('lists only pages the viewer can open, a page with a passphrase on its private link included', async () => {
    const [team, other] = [await makeTeam('North'), await makeTeam('South')];
    const author = await member(team);
    const viewer = await member(team);
    const gated = await makePage(author, team, {
      accessGate: { kind: 'passphrase', passphraseHash: 'x' },
      shareToken: 'abc',
    });
    await makePage(author, other);
    await makePage(author, team, { visibility: 'private' });
    await makePage(author, team, { visibility: 'public' });
    await makePage(author, team, { tier: 'user', scopeId: author, organizationId: team });

    const listed = ids(await openTab(viewer));

    expect(listed).toEqual([gated]);
    for (const publicId of listed) {
      expect(await checkVisibility((await stored(publicId)) as never, (await signedIn(viewer)) as never)).toEqual({
        ok: true,
      });
    }
  });

  it.each([
    ['taken down', { moderationStatus: 'taken_down' }, {}],
    ['reported by enough people', { moderationStatus: 'reported', reportCount: 3 }, {}],
    ['deleted', { deletedAt: new Date() }, {}],
    ["a banned author's", {}, { isBanned: true }],
  ])('leaves out a page that is %s', async (_label, page, author) => {
    const team = await makeTeam('North');
    await makePage(await member(team, author), team, page);
    expect(ids(await openTab(await member(team)))).toEqual([]);
  });

  it('never returns a team page from a public tab, search, tag, rail or signed-out list, both flags set', async () => {
    const team = await makeTeam('North');
    const author = await member(team, { name: 'Zed Quill' });
    const viewer = await member(team);
    await makePage(author, team, {
      listedInExplore: true,
      exploreAudience: 'everyone',
      title: 'Zephyr',
      tags: ['zephyr'],
    });
    const shown = await makePage(viewer, team, {
      tier: 'user',
      scopeId: viewer,
      visibility: 'public',
      listedInExplore: true,
      listedForTeam: false,
      exploreAudience: 'everyone',
    });

    for (const reader of [viewer, await makeUser({ isAdmin: true })]) {
      for (const tab of ['trending', 'new', 'views']) {
        const all = await openTab(reader, { tab });
        expect(ids(all)).toEqual([shown]);
        expect(all.rail?.creators).toHaveLength(1);
        expect(all.rail?.tags).toEqual([]);
        for (const filter of [{ q: 'zephyr' }, { q: 'quill' }, { tag: 'zephyr' }]) {
          expect(ids(await openTab(reader, { tab, ...filter }))).toEqual([]);
        }
      }
    }
    for (const tab of ['trending', 'new', 'views']) {
      const visitor = await listPublicExplorePages({ query: ExplorePublicQuerySchema.parse({ tab }) as ExploreQuery });
      expect(ids(visitor)).toEqual([shown]);
      expect(visitor.rail?.tags).toEqual([]);
    }
    expect(ExplorePublicQuerySchema.safeParse({ tab: 'team' }).success).toBe(false);
  });
});

describe('reacting to a team page', () => {
  it('works for a member, not for an outsider, a former member or the owner', async () => {
    const team = await makeTeam('North');
    const [author, viewer, former] = [await member(team), await member(team), await member(team)];
    const otherTeamMember = await member(await makeTeam('South'));
    await dropMembership(former, team);
    const publicId = await makePage(author, team);
    const react = async (userId: string) =>
      (
        await addExploreReaction({
          publicId,
          userId,
          type: EXPLORE_REACTION_TYPES[0],
          teamId: await viewerTeamId(await signedIn(userId)),
        })
      ).status;

    expect(await react(viewer)).toBe('ok');
    expect(await react(await makeUser({ isAdmin: true }))).toBe('not_found');
    expect(await react(former)).toBe('not_found');
    expect(await react(otherTeamMember)).toBe('not_found');
    expect(await react(author)).toBe('own_page');
  });
});

describe('when people and teams change', () => {
  it('a viewer who leaves or is removed loses the pages on the next request', async () => {
    const team = await makeTeam('North');
    const viewer = await member(team);
    await makePage(await member(team), team);
    expect(ids(await openTab(viewer))).toHaveLength(1);

    await dropMembership(viewer, team);
    await setCurrentTeam(viewer, null);

    expect(await openTab(viewer)).toEqual({ items: [], nextSkip: null });
  });

  it('a viewer who switches team sees the new team only, under its id', async () => {
    const [north, south] = [await makeTeam('North'), await makeTeam('South')];
    const viewer = await member(north);
    const northPage = await makePage(await member(north), north);
    const southPage = await makePage(await member(south), south);
    expect(await openTab(viewer)).toMatchObject({ teamId: north, items: [{ publicId: northPage }] });

    await join(viewer, south);

    const result = await openTab(viewer);
    expect(result.teamId).toBe(south);
    expect(ids(result)).toEqual([southPage]);
  });

  it("an author's pages stay listed under the person who takes them over, who can turn them off", async () => {
    const team = await makeTeam('North');
    const [author, successor, viewer] = [
      await member(team),
      await member(team, { name: 'Next Owner' }),
      await member(team),
    ];
    const publicId = await makePage(author, team, { listedInExplore: true });

    await publishedArtifactRepository.transferOrgTierOwnership(team, author, successor);
    await dropMembership(author, team);
    await setCurrentTeam(author, null);

    expect((await openTab(viewer)).items).toMatchObject([{ publicId, publisher: { displayName: 'Next Owner' } }]);
    expect(await stored(publicId)).toMatchObject({ listedForTeam: true, listedInExplore: false });
    expect(ids(await openTab(author))).toEqual([]);
    await patchAs(successor, publicId, { listedForTeam: false });
    expect(ids(await openTab(viewer))).toEqual([]);
  });

  it('a deleted team lists for nobody, whether or not an account still points at it', async () => {
    const team = await makeTeam('North');
    const viewer = await member(team);
    await makePage(await member(team), team);

    await Organization.updateOne({ _id: team }, { $set: { deletedAt: new Date() } });
    expect(ids(await openTab(viewer))).toEqual([]);
    await setCurrentTeam(viewer, null);
    expect(ids(await openTab(viewer))).toEqual([]);
  });

  it.each(['public', 'private'] as const)('a Team page made %s leaves the team list, public listing off', async to => {
    const team = await makeTeam('North');
    const author = await member(team);
    const publicId = await makePage(author, team);

    await patchAs(author, publicId, { visibility: to });

    const page = await stored(publicId);
    expect(page.listedForTeam).toBe(false);
    expect(page.listedInExplore).not.toBe(true);
    expect(ids(await openTab(await member(team)))).toEqual([]);
  });

  it.each(['public', 'private'] as const)('a %s page its owner shares with the team is listed', async from => {
    const team = await makeTeam('North');
    const author = await member(team);
    const publicId = await makePage(author, team, { visibility: from, listedForTeam: false });

    await patchAs(author, publicId, { visibility: 'organization' });

    expect(ids(await openTab(await member(team)))).toEqual([publicId]);
  });

  it('the same change by someone else who manages the page stays off, and only the owner can turn it on', async () => {
    const team = await makeTeam('North');
    const author = await member(team);
    const admin = await member(team, { isAdmin: true });
    const publicId = await makePage(author, team, { visibility: 'private', listedForTeam: false });

    await patchAs(admin, publicId, { visibility: 'organization' });
    expect((await stored(publicId)).listedForTeam).toBe(false);
    await expect(patchAs(admin, publicId, { listedForTeam: true })).rejects.toMatchObject({ statusCode: 403 });
    expect((await stored(publicId)).listedForTeam).toBe(false);

    await patchAs(author, publicId, { listedForTeam: true });
    expect((await stored(publicId)).listedForTeam).toBe(true);
    await patchAs(admin, publicId, { listedForTeam: false });
    expect((await stored(publicId)).listedForTeam).toBe(false);
  });
});

describe('the team listing switch', () => {
  it('refuses to turn on for a page that is not shared with a team', async () => {
    const team = await makeTeam('North');
    const author = await member(team);
    const isPrivate = await makePage(author, team, { visibility: 'private', listedForTeam: false });
    // Personal pages qualify only while public: see "a personal page shown to the team".
    const personal = await makePage(author, team, {
      tier: 'user',
      scopeId: author,
      organizationId: team,
      listedForTeam: false,
    });

    for (const publicId of [isPrivate, personal]) {
      await expect(patchAs(author, publicId, { listedForTeam: true })).rejects.toMatchObject({ statusCode: 400 });
      expect((await stored(publicId)).listedForTeam).toBe(false);
    }
  });

  it('is turned on only from a signed-in session, and off from an API key too', async () => {
    const team = await makeTeam('North');
    const author = await member(team);
    const publicId = await makePage(author, team, { listedForTeam: false });
    const credential = { credential: { kind: 'api_key' } as never };

    await expect(patchAs(author, publicId, { listedForTeam: true }, credential)).rejects.toMatchObject({
      statusCode: 403,
    });
    await patchAs(author, publicId, { listedForTeam: true });
    await patchAs(author, publicId, { listedForTeam: false }, credential);
    expect((await stored(publicId)).listedForTeam).toBe(false);
  });

  it('keeps the choice made in the same request as the move to Team', async () => {
    const team = await makeTeam('North');
    const author = await member(team);
    const publicId = await makePage(author, team, { visibility: 'private', listedForTeam: false });
    await patchAs(author, publicId, { visibility: 'organization', listedForTeam: false });
    expect(await stored(publicId)).toMatchObject({ visibility: 'organization', listedForTeam: false });
  });

  it('leaves the value alone on an edit that keeps the page a Team page', async () => {
    const team = await makeTeam('North');
    const author = await member(team);
    for (const listedForTeam of [true, false]) {
      const publicId = await makePage(author, team, { listedForTeam });
      await patchAs(author, publicId, { title: 'Renamed', visibility: 'organization' });
      expect(await stored(publicId)).toMatchObject({ title: 'Renamed', listedForTeam });
    }
  });

  it('lists nothing by itself while Explore is off, and can still be turned off', async () => {
    const team = await makeTeam('North');
    const author = await member(team);
    const moved = await makePage(author, team, { visibility: 'private', listedForTeam: false });
    const listed = await makePage(author, team);
    exploreSetting.on = false;

    await patchAs(author, moved, { visibility: 'organization' });
    expect((await stored(moved)).listedForTeam).toBe(false);
    await expect(patchAs(author, moved, { listedForTeam: true })).rejects.toMatchObject({ statusCode: 403 });
    await patchAs(author, listed, { listedForTeam: false });
    expect((await stored(listed)).listedForTeam).toBe(false);
  });

  it('answers 409 when the page changes hands while it is being turned on', async () => {
    const team = await makeTeam('North');
    const [author, successor] = [await member(team), await member(team)];
    const publicId = await makePage(author, team, { listedForTeam: false });
    const realSave = PublishedArtifact.prototype.save;
    const save = vi.spyOn(PublishedArtifact.prototype, 'save').mockImplementationOnce(async function (this: unknown) {
      await PublishedArtifact.updateOne({ publicId }, { $set: { ownerId: successor } });
      return realSave.call(this as never);
    });

    await expect(patchAs(author, publicId, { listedForTeam: true })).rejects.toMatchObject({ statusCode: 409 });
    save.mockRestore();
    expect(await stored(publicId)).toMatchObject({ ownerId: successor, listedForTeam: false });
  });
});

describe('a personal page shown to the team', () => {
  const PASSPHRASE = { kind: 'passphrase', passphraseHash: 'x' };
  const makePersonal = (author: string, team: string, over: Record<string, unknown> = {}) =>
    makePage(author, team, {
      tier: 'user',
      scopeId: author,
      visibility: 'public',
      accessGate: PASSPHRASE,
      listedForTeam: false,
      ...over,
    });
  /** The page's own admission, with no passphrase entered. */
  const opens = async (publicId: string, viewerId: string | null) => {
    const page = await stored(publicId);
    const viewer = viewerId ? await signedIn(viewerId) : undefined;
    const access = await checkVisibility(
      {
        ...page,
        accessGate: page.accessGate ?? null,
        organizationId: page.organizationId ?? null,
        ...teamShareFields(page),
      } as never,
      viewer && { ...viewer, organizationId: viewer.organizationId ? String(viewer.organizationId) : null },
      { passphraseVerified: false }
    );
    return access.ok;
  };
  async function shared(over: Record<string, unknown> = {}) {
    const team = await makeTeam('North');
    const author = await member(team);
    const mate = await member(team);
    const publicId = await makePersonal(author, team, over);
    await patchAs(author, publicId, { listedForTeam: true });
    return { team, author, mate, publicId };
  }

  it('is off by default: teammates neither find it nor open it', async () => {
    const team = await makeTeam('North');
    const author = await member(team);
    const mate = await member(team);
    const publicId = await makePersonal(author, team);
    expect(ids(await openTab(mate))).toEqual([]);
    expect(await opens(publicId, mate)).toBe(false);
  });

  it.each([
    ['passphrase', PASSPHRASE],
    ['email domain', { kind: 'domain', allowedDomains: ['elsewhere.test'] }],
  ])('lets members find and open a page with a %s gate, and nobody else', async (_kind, accessGate) => {
    const { team, mate, publicId } = await shared({ accessGate });
    const other = await makeTeam('South');
    const outsider = await member(other);
    const stalePointer = await makeUser({ organizationId: oid(team) });

    expect(await stored(publicId)).toMatchObject({ listedForTeam: true, teamOrganizationId: team });
    expect(ids(await openTab(mate))).toEqual([publicId]);
    expect(await opens(publicId, mate)).toBe(true);
    for (const viewer of [outsider, stalePointer, await makeUser()]) {
      expect(ids(await openTab(viewer))).toEqual([]);
      expect(await opens(publicId, viewer)).toBe(false);
    }
    expect(await opens(publicId, null)).toBe(false);
  });

  it('tells its owner, in their own page list, which team it is shown to', async () => {
    const { team, author, publicId } = await shared();
    const { items } = await listPublishedPages({ user: (await signedIn(author)) as never, mine: true });
    expect(items).toMatchObject([{ publicId, listedForTeam: true, teamOrganizationId: team }]);
  });

  it('never reaches a public tab or the signed-out list while it is gated', async () => {
    const { mate } = await shared();
    for (const tab of ['new', 'trending']) expect(ids(await openTab(mate, { tab }))).toEqual([]);
    const visitor = await listPublicExplorePages({
      query: ExplorePublicQuerySchema.parse({ tab: 'new' }) as ExploreQuery,
    });
    expect(ids(visitor)).toEqual([]);
  });

  it('ends for a member who leaves', async () => {
    const { team, mate, publicId } = await shared();
    await dropMembership(mate, team);
    expect(ids(await openTab(mate))).toEqual([]);
    expect(await opens(publicId, mate)).toBe(false);
  });

  it('ends for a member who works in another team, until they switch back', async () => {
    const { team, mate, publicId } = await shared();
    await join(mate, await makeTeam('South'));
    expect(await opens(publicId, mate)).toBe(false);
    await setCurrentTeam(mate, team);
    expect(await opens(publicId, mate)).toBe(true);
  });

  it('ends for everyone when its owner leaves, but not when the owner switches team', async () => {
    const { team, author, mate, publicId } = await shared();
    await join(author, await makeTeam('South'));
    expect(ids(await openTab(mate))).toEqual([publicId]);
    expect(await opens(publicId, mate)).toBe(true);

    await dropMembership(author, team);
    expect(ids(await openTab(mate))).toEqual([]);
    expect(await opens(publicId, mate)).toBe(false);
  });

  it('ends when the team is deleted', async () => {
    const { team, mate, publicId } = await shared();
    await Organization.updateOne({ _id: team }, { $set: { deletedAt: new Date() } });
    expect(await opens(publicId, mate)).toBe(false);
  });

  it('ends when the owner turns it off or makes the page private, and going public again does not restore it', async () => {
    const { author, mate, publicId } = await shared({ accessGate: undefined });
    await patchAs(author, publicId, { visibility: 'private' });
    expect(await opens(publicId, mate)).toBe(false);
    await patchAs(author, publicId, { visibility: 'public' });
    expect((await stored(publicId)).listedForTeam).toBe(false);

    await patchAs(author, publicId, { listedForTeam: true });
    await patchAs(author, publicId, { listedForTeam: false });
    expect(ids(await openTab(mate))).toEqual([]);
    expect((await stored(publicId)).teamOrganizationId).toBeUndefined();
  });

  it('tells the team list which pages are behind a passphrase, and only that list', async () => {
    const { author, team, mate, publicId } = await shared();
    const open = await makePersonal(author, team, { accessGate: undefined, listedInExplore: true });
    await patchAs(author, open, { listedForTeam: true });
    const flags = (await openTab(mate)).items.map(item => [item.publicId, item.passphraseProtected]);
    expect(Object.fromEntries(flags)).toEqual({ [publicId]: true, [open]: undefined });
    expect(JSON.stringify(await openTab(mate, { tab: 'new' }))).not.toContain('passphraseProtected');
  });

  it('answers 409 when a gate is added while an open page is being shown to the team', async () => {
    const team = await makeTeam('North');
    const author = await member(team);
    const publicId = await makePersonal(author, team, { accessGate: undefined });
    const realSave = PublishedArtifact.prototype.save;
    const save = vi.spyOn(PublishedArtifact.prototype, 'save').mockImplementationOnce(async function (this: unknown) {
      await PublishedArtifact.updateOne({ publicId }, { $set: { accessGate: PASSPHRASE } });
      return realSave.call(this as never);
    });
    await expect(patchAs(author, publicId, { listedForTeam: true })).rejects.toMatchObject({ statusCode: 409 });
    save.mockRestore();
    expect((await stored(publicId)).listedForTeam).toBe(false);
  });

  it('survives an unrelated edit', async () => {
    const { author, publicId } = await shared();
    await patchAs(author, publicId, { title: 'Renamed', visibility: 'public' });
    expect(await stored(publicId)).toMatchObject({ title: 'Renamed', listedForTeam: true });
  });

  it('takes the team from the account: refused without one, or with one the owner has left', async () => {
    const team = await makeTeam('North');
    const loner = await makeUser();
    const former = await makeUser({ organizationId: oid(team) });
    for (const author of [loner, former]) {
      const publicId = await makePersonal(author, team);
      await expect(patchAs(author, publicId, { listedForTeam: true })).rejects.toMatchObject({ statusCode: 403 });
      expect((await stored(publicId)).teamOrganizationId).toBeUndefined();
    }
  });

  it('cannot be turned on by an admin or an API key', async () => {
    const team = await makeTeam('North');
    const author = await member(team);
    const admin = await member(team, { isAdmin: true });
    const publicId = await makePersonal(author, team);
    await expect(patchAs(admin, publicId, { listedForTeam: true })).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      patchAs(author, publicId, { listedForTeam: true }, { credential: { kind: 'api_key' } as never })
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('can be reacted to by a member only', async () => {
    const { team, mate, publicId } = await shared();
    const react = (userId: string, teamId: string | null) =>
      addExploreReaction({ userId, teamId, publicId, type: EXPLORE_REACTION_TYPES[0] });
    expect(await react(mate, team)).toMatchObject({ status: 'ok', myReactions: [EXPLORE_REACTION_TYPES[0]] });
    expect(await react(await makeUser(), null)).toEqual({ status: 'not_found' });
  });
});
