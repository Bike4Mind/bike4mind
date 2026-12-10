// @vitest-environment node
import { createMocks } from 'node-mocks-http';
import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Invite, Session, User, inviteRepository } from '@bike4mind/database';
// A replica set, not createMongoServer(): the revoke runs inside withTransaction, which a standalone mongod refuses.
import {
  createMongoReplSet,
  MONGO_TEST_TIMEOUT_MS,
  settleAutoIndexBuilds,
} from '../../../../../../../../packages/database/src/__test__/createMongoServer';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

/**
 * Create then revoke a link-only session share link through the real v1 handlers, repositories and
 * sharing service on a real mongod, and check what the link's holder is then told. Auth, rate limiting,
 * the outbound gate, the send budget and analytics are stubbed; the route-layer cases live in
 * ./sessionSharing.integration.test.ts.
 */

vi.mock('@server/middlewares/defineNextRoute', () => ({
  nextRouteForContract: () => {
    const handlers: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const on = (method: string) => (fn: (req: unknown, res: unknown) => unknown) => ((handlers[method] = fn), chain);
    const chain: Record<string, unknown> = Object.assign(
      async (req: { method: string }, res: unknown) => handlers[req.method]?.(req, res),
      { get: on('GET'), post: on('POST'), delete: on('DELETE') }
    );
    return chain;
  },
}));
vi.mock('@server/middlewares/dispatchByMethod', () => ({
  dispatchByMethod:
    (routes: Record<string, (req: unknown, res: unknown) => unknown>) => (req: { method: string }, res: unknown) =>
      routes[req.method](req, res),
}));
vi.mock('@server/middlewares/perUserRateLimit', () => ({ perUserRateLimit: () => vi.fn() }));
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({
  assertOutboundActionAllowed: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@server/utils/inviteSendLimits', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  reserveInviteSendBudget: vi.fn().mockResolvedValue({ release: vi.fn().mockResolvedValue(undefined) }),
}));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({
  logEvent: vi.fn().mockResolvedValue(undefined),
  logEventSafe: vi.fn().mockResolvedValue(undefined),
}));

let database: MongoMemoryReplSet;
// any: the stubbed contract routers take node-mocks-http requests, which lack the prelude-only fields.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let invitesHandler: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let inviteHandler: any;
let canViewInvite: typeof import('@server/managers/inviteManager').canViewInvite;

beforeAll(async () => {
  database = await createMongoReplSet();
  await mongoose.connect(database.getUri(), { autoIndex: false });
  invitesHandler = (await import('../invites/index')).default;
  inviteHandler = (await import('../invites/[invite_id]')).default;
  ({ canViewInvite } = await import('@server/managers/inviteManager'));
  await settleAutoIndexBuilds(mongoose);
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
});

afterAll(async () => {
  await mongoose.disconnect();
  await database?.stop();
});

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

async function call(handler: unknown, method: string, user: object, extra: Record<string, unknown>) {
  const { req, res } = createMocks({ method: method as 'GET' });
  Object.assign(req, { user, logger, ...extra });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (handler as any)(req, res);
  return res;
}

describe('session share link revoke (real mongod)', () => {
  it('a link-only invite revoked via the v1 DELETE reads as revoked to the link holder', async () => {
    const ownerDoc = await User.create({ username: 'share-owner', name: 'Owner', email: 'owner@example.com' });
    const holderDoc = await User.create({ username: 'link-holder', name: 'Holder', email: 'holder@example.com' });
    const owner = (await User.findById(ownerDoc.id))!;
    const holder = (await User.findById(holderDoc.id))!;
    const session = await Session.create({
      name: 'Notes',
      userId: owner.id,
      lastUpdated: new Date(),
      firstCreated: new Date(),
    });
    const id = String(session.id);

    const created = await call(invitesHandler, 'POST', owner, {
      validated: { permissions: ['read'] },
      validatedParams: { id },
    });
    expect(created.statusCode).toBe(200);
    const body = created._getJSONData();
    expect(body.link).toMatch(/\/share\/[^/]+$/);
    expect(body.revoked_at).toBeNull();

    const live = (await inviteRepository.findById(body.id))!;
    expect(await canViewInvite(holder, live)).toBe('allowed');

    const revoked = await call(inviteHandler, 'DELETE', owner, { validatedParams: { id, invite_id: body.id } });
    expect(revoked.statusCode).toBe(204);

    const stored = (await inviteRepository.findById(body.id))!;
    expect(stored.revokedAt).toBeInstanceOf(Date);
    expect(stored.remaining).toBe(0);
    expect(await canViewInvite(holder, stored)).toBe('revoked');

    const listed = await call(invitesHandler, 'GET', owner, { validatedQuery: { limit: 20 }, validatedParams: { id } });
    expect(listed.statusCode).toBe(200);
    expect(listed._getJSONData().data).toEqual([
      expect.objectContaining({ id: body.id, revoked_at: expect.any(String) }),
    ]);
  });

  async function ownerHolderAndLink() {
    const ownerDoc = await User.create({ username: 'share-owner', name: 'Owner', email: 'owner@example.com' });
    const holderDoc = await User.create({ username: 'link-holder', name: 'Holder', email: 'holder@example.com' });
    const owner = (await User.findById(ownerDoc.id))!;
    const holder = (await User.findById(holderDoc.id))!;
    const session = await Session.create({
      name: 'Notes',
      userId: owner.id,
      lastUpdated: new Date(),
      firstCreated: new Date(),
    });
    const id = String(session.id);
    const created = await call(invitesHandler, 'POST', owner, {
      validated: { permissions: ['read'] },
      validatedParams: { id },
    });
    expect(created.statusCode).toBe(200);
    return { owner, holder, id, inviteId: created._getJSONData().id as string };
  }

  it('a link-only invite past its expiry reads as expired to the link holder', async () => {
    const { holder, inviteId } = await ownerHolderAndLink();
    await Invite.updateOne({ _id: inviteId }, { $set: { expiresAt: new Date(Date.now() - 60_000) } });

    expect(await canViewInvite(holder, (await inviteRepository.findById(inviteId))!)).toBe('expired');
  });

  it.each([
    ['a named invite', { $set: { isLinkOnly: false, 'recipients.pending': ['named@example.com'] } }],
    ['a pre-flag named invite', { $set: { 'recipients.pending': ['named@example.com'] }, $unset: { isLinkOnly: 1 } }],
  ])('%s revoked via the v1 DELETE is not stamped and stays denied to others', async (_label, update) => {
    const { owner, holder, id, inviteId } = await ownerHolderAndLink();
    await Invite.updateOne({ _id: inviteId }, update);

    const revoked = await call(inviteHandler, 'DELETE', owner, { validatedParams: { id, invite_id: inviteId } });
    expect(revoked.statusCode).toBe(204);

    const stored = (await inviteRepository.findById(inviteId))!;
    expect(stored.remaining).toBe(0);
    expect(stored.revokedAt ?? null).toBeNull();
    expect(await canViewInvite(holder, stored)).toBe('denied');
  });

  it('revoking the same invite twice is 204 both times and keeps the first revokedAt', async () => {
    const { owner, id, inviteId } = await ownerHolderAndLink();
    const args = { validatedParams: { id, invite_id: inviteId } };

    expect((await call(inviteHandler, 'DELETE', owner, args)).statusCode).toBe(204);
    const first = (await inviteRepository.findById(inviteId))!.revokedAt;
    expect(first).toBeInstanceOf(Date);

    expect((await call(inviteHandler, 'DELETE', owner, args)).statusCode).toBe(204);
    expect((await inviteRepository.findById(inviteId))!.revokedAt).toEqual(first);
  });

  it('a non-owner with a share grant on the session can revoke its invite', async () => {
    const { id, inviteId } = await ownerHolderAndLink();
    const sharerDoc = await User.create({ username: 'sharer', name: 'Sharer', email: 'sharer@example.com' });
    const sharer = (await User.findById(sharerDoc.id))!;
    await Session.updateOne({ _id: id }, { $set: { users: [{ userId: sharer.id, permissions: ['read', 'share'] }] } });

    const revoked = await call(inviteHandler, 'DELETE', sharer, { validatedParams: { id, invite_id: inviteId } });
    expect(revoked.statusCode).toBe(204);
    expect((await inviteRepository.findById(inviteId))!.remaining).toBe(0);
  });

  it('pages status=pending invites across two cursor pages without duplicates or other statuses', async () => {
    const { owner, id } = await ownerHolderAndLink();
    const makeInvite = async (recipients: { pending: string[]; accepted: string[] }) => {
      const res = await call(invitesHandler, 'POST', owner, {
        validated: { permissions: ['read'] },
        validatedParams: { id },
      });
      const inviteId = res._getJSONData().id as string;
      await Invite.updateOne({ _id: inviteId }, { $set: { recipients } });
      return inviteId;
    };
    const pending = [
      await makeInvite({ pending: ['a@example.com'], accepted: [] }),
      await makeInvite({ pending: ['b@example.com'], accepted: [] }),
      await makeInvite({ pending: ['c@example.com'], accepted: [] }),
    ];
    await makeInvite({ pending: [], accepted: ['d@example.com'] });

    const list = async (cursor?: string) =>
      (
        await call(invitesHandler, 'GET', owner, {
          validatedQuery: { limit: 2, status: 'pending', ...(cursor && { cursor }) },
          validatedParams: { id },
        })
      )._getJSONData();
    const page1 = await list();
    expect(page1.data).toHaveLength(2);
    expect(page1.next_cursor).toEqual(expect.any(String));
    const page2 = await list(page1.next_cursor);
    expect(page2.next_cursor).toBeNull();

    const ids = [...page1.data, ...page2.data].map((i: { id: string }) => i.id);
    expect(ids).toHaveLength(3);
    expect([...ids].sort()).toEqual([...pending].sort());
  });
});
