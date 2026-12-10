import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
// createMongoServer is not exported from the package barrel / dist; deep-import the source.
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../packages/database/src/__test__/createMongoServer';
import { Annotation, Organization, PublishedArtifact } from '@bike4mind/database';
import { countOpenComments, listCommentInbox, type CommentInboxInput } from './commentInbox';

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
beforeEach(() => vi.stubEnv('APP_URL', 'https://app.example.com'));
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await mongoose.connection.dropDatabase();
});

const OWNER = 'owner';
const T = (minute: number) => new Date(Date.UTC(2026, 9, 1, 12, minute));

const page = (publicId: string, ownerId = OWNER, over: Record<string, unknown> = {}) =>
  PublishedArtifact.create({
    publicId,
    tier: 'user',
    scopeId: ownerId,
    slug: `s-${publicId}`,
    title: `Title ${publicId}`,
    ownerId,
    visibility: 'private',
    source: { kind: 'bundle' },
    storageKeyPrefix: '',
    manifest: [],
    ...over,
  });

let seq = 0;
/** Raw insert so createdAt/updatedAt are exactly what the test says, not "now". */
async function comment(publicId: string, over: Record<string, unknown> = {}) {
  seq += 1;
  const _id = new mongoose.Types.ObjectId();
  await Annotation.collection.insertOne({
    _id,
    publicId,
    kind: 'comment',
    authorId: 'viewer',
    authorDisplayName: 'Viewer',
    body: `c${seq}`,
    threadRootId: null,
    resolvedAt: null,
    deletedAt: null,
    createdAt: T(0),
    updatedAt: T(0),
    ...over,
  });
  return String(_id);
}

const inbox = (over: Partial<CommentInboxInput> = {}) =>
  listCommentInbox({ userId: OWNER, status: 'open', page: { limit: 100 }, ...over });
const ids = (r: Awaited<ReturnType<typeof inbox>>) => r.items.map(i => i.comment.id);

describe('listCommentInbox (real database)', () => {
  it("returns only live comments on the caller's own live pages, with page identity", async () => {
    await page('mine');
    await page('theirs', 'someone-else');
    await page('gone', OWNER, { deletedAt: T(0) });
    const keep = await comment('mine');
    await comment('theirs');
    await comment('gone');
    await comment('mine', { deletedAt: T(1) });
    await comment('mine', { kind: 'approval' });

    const result = await inbox();

    expect(ids(result)).toEqual([keep]);
    expect(result.items[0].page).toEqual({
      publicId: 'mine',
      title: 'Title mine',
      url: 'https://app.example.com/p/u/owner/s-mine',
      openCommentCount: 1,
      sha256Index: null,
    });
    expect(result.hasMore).toBe(false);
  });

  it("gives each item its page's current version sha", async () => {
    const sha = 'f'.repeat(64);
    await page('mine', OWNER, { sha256Index: sha });
    await comment('mine', { artifactVersionSha: 'a'.repeat(64) });

    const [item] = (await inbox()).items;

    expect(item.page.sha256Index).toBe(sha);
    expect(item.comment.artifactVersionSha).toBe('a'.repeat(64));
  });

  it('does not show an admin the pages of other users', async () => {
    await page('theirs', 'someone-else');
    await comment('theirs');

    expect((await listCommentInbox({ userId: 'admin', status: 'all', page: { limit: 100 } })).items).toEqual([]);
  });

  it('drops org-tier pages the caller no longer holds: an org they left, or a deleted org', async () => {
    const member = await Organization.create({ name: 'Member Org', userId: OWNER, seats: 5 });
    const left = await Organization.create({ name: 'Left Org', userId: 'someone-else', seats: 5 });
    const deleted = await Organization.create({ name: 'Deleted Org', userId: OWNER, seats: 5 });
    await Organization.collection.updateOne({ _id: deleted._id }, { $set: { deletedAt: T(0) } });
    const org = (publicId: string, scopeId: unknown) =>
      page(publicId, OWNER, { tier: 'organization', scopeId: String(scopeId) });
    await page('mine');
    await org('held', member._id);
    await org('left', left._id);
    await org('deleted', deleted._id);
    const keepUser = await comment('mine', { updatedAt: T(1) });
    const keepOrg = await comment('held', { updatedAt: T(2) });
    await comment('left', { updatedAt: T(3) });
    await comment('deleted', { updatedAt: T(4) });

    expect(ids(await inbox({ status: 'all' }))).toEqual([keepUser, keepOrg]);
  });

  it('defaults to open comments; status all includes resolved ones', async () => {
    await page('mine');
    const open = await comment('mine', { updatedAt: T(1) });
    const resolved = await comment('mine', { resolvedAt: T(2), updatedAt: T(2) });

    expect(ids(await inbox())).toEqual([open]);
    expect(ids(await inbox({ status: 'all' }))).toEqual([open, resolved]);
  });

  it('since matches new comments and old ones changed after it, but not untouched old ones', async () => {
    await page('mine');
    await comment('mine', { createdAt: T(0), updatedAt: T(0) });
    const edited = await comment('mine', { createdAt: T(0), updatedAt: T(20) });
    const resolved = await comment('mine', { createdAt: T(0), updatedAt: T(25), resolvedAt: T(25) });
    const fresh = await comment('mine', { createdAt: T(30), updatedAt: T(30) });
    const atBoundary = await comment('mine', { createdAt: T(10), updatedAt: T(10) });

    expect(ids(await inbox({ status: 'all', since: T(10) }))).toEqual([atBoundary, edited, resolved, fresh]);
    // The documented contract: a resolve after `since` is only visible with status=all.
    expect(ids(await inbox({ since: T(10) }))).toEqual([atBoundary, edited, fresh]);
  });

  it('pages on (updatedAt, _id) so tied rows across pages each appear exactly once', async () => {
    await page('a');
    await page('b');
    const all: string[] = [];
    for (let i = 0; i < 7; i++) all.push(await comment(i % 2 ? 'a' : 'b', { updatedAt: T(i < 4 ? 5 : 6) }));

    const seen: string[] = [];
    let after: CommentInboxInput['page']['after'];
    for (;;) {
      const r = await inbox({ page: { limit: 3, after } });
      seen.push(...ids(r));
      if (!r.hasMore) break;
      const last = r.items[r.items.length - 1].comment;
      after = { at: new Date(last.updatedAt), id: last.id };
    }

    expect(seen).toHaveLength(7);
    expect(new Set(seen)).toEqual(new Set(all));
  });

  it("gives each item its page's open count, matching the page's unresolved comments", async () => {
    await page('a');
    await page('b');
    await comment('a');
    await comment('a');
    await comment('a', { resolvedAt: T(1) });
    await comment('b', { resolvedAt: T(1) });
    await comment('a', { deletedAt: T(1) });

    const result = await inbox({ status: 'all' });
    const unresolvedOn = (publicId: string) =>
      result.items.filter(i => i.page.publicId === publicId && i.comment.resolvedAt === null).length;

    for (const { page: p } of result.items) expect(p.openCommentCount).toBe(unresolvedOn(p.publicId));
    expect(Object.fromEntries(result.items.map(i => [i.page.publicId, i.page.openCommentCount]))).toEqual({
      a: 2,
      b: 0,
    });
  });

  it('runs no annotation query for a user with no pages', async () => {
    const find = vi.spyOn(Annotation, 'find');

    expect(await inbox()).toEqual({ items: [], hasMore: false });
    expect(find).not.toHaveBeenCalled();
  });
});

describe('countOpenComments (real database)', () => {
  it('counts unresolved live comments per page, 0 for a page with none', async () => {
    await comment('a');
    await comment('a', { resolvedAt: T(1) });
    await comment('a', { deletedAt: T(1) });

    expect(await countOpenComments(['a', 'b'])).toEqual(
      new Map([
        ['a', 1],
        ['b', 0],
      ])
    );
  });
});
