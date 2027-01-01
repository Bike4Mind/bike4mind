// @vitest-environment node
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { createMocks } from 'node-mocks-http';
import { Session } from '@bike4mind/database';
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../../../packages/database/src/__test__/createMongoServer';

type RouteHandler = (req: unknown, res: unknown) => unknown;

const h = vi.hoisted(() => ({
  handlers: {} as Record<string, RouteHandler>,
  findLiveById: vi.fn(),
  rescope: vi.fn(),
}));

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

vi.mock('@server/middlewares/baseApi', () => {
  const chain = {
    use: () => chain,
    post: (fn: RouteHandler) => ((h.handlers.POST = fn), chain),
    delete: (fn: RouteHandler) => ((h.handlers.DELETE = fn), chain),
  };
  return { baseApi: () => chain };
});
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({ requireFeatureEnabled: () => 'flag' }));
vi.mock('@bike4mind/database/models/auth/SessionModel', async importOriginal => {
  const original = await importOriginal<typeof import('@bike4mind/database/models/auth/SessionModel')>();
  return {
    ...original,
    sessionRepository: {
      ...original.sessionRepository,
      shareable: { findShareAccessById: async (_user: unknown, id: string) => ({ id }) },
    },
  };
});
vi.mock('@bike4mind/database/models/infra/admin/SpaceModel', () => ({
  spaceRepository: { findLiveById: h.findLiveById },
}));
vi.mock('@server/websocket/rescopeUserSubscriptions', () => ({ rescopeUserSubscriptions: h.rescope }));
vi.mock('@server/spaces/spaceAccess', () => ({ loadSpaceForMember: vi.fn() }));

await import('../space-shares');

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

afterEach(async () => {
  vi.clearAllMocks();
  await Session.collection.deleteMany({});
});

const SPACE_ID = 'space-1';

const seed = async (spaces: { spaceId: string; permissions: string[] }[]) => {
  const _id = new mongoose.Types.ObjectId();
  const now = new Date();
  await Session.collection.insertOne({
    _id,
    name: 'nb',
    userId: 'owner',
    lastUpdated: now,
    firstCreated: now,
    spaces,
    updatedAt: now,
  });
  return String(_id);
};

const unshare = async (id: string) => {
  const { req, res } = createMocks({ method: 'DELETE', query: { id, spaceId: SPACE_ID } });
  Object.assign(req, { user: { id: 'sharer', groups: [] } });
  await h.handlers.DELETE(req, res);
  return res;
};

const pull = (id: string) =>
  Session.updateOne(
    { _id: id, 'spaces.spaceId': SPACE_ID },
    { $pull: { spaces: { spaceId: SPACE_ID } } },
    { runValidators: true }
  );

describe('space share pull filter', () => {
  it('modifies nothing when the share is absent and one document when present', async () => {
    const absent = await seed([{ spaceId: 'other-space', permissions: ['read'] }]);
    expect((await pull(absent)).modifiedCount).toBe(0);

    const present = await seed([{ spaceId: SPACE_ID, permissions: ['read'] }]);
    expect((await pull(present)).modifiedCount).toBe(1);
  });
});

describe('DELETE /api/sessions/[id]/space-shares against a real Session', () => {
  it('reports no change, and rescopes nobody, when the notebook is not shared with the Space', async () => {
    const id = await seed([{ spaceId: 'other-space', permissions: ['read'] }]);
    h.findLiveById.mockResolvedValue({ id: SPACE_ID, ownerUserId: 'space-owner', members: [] });

    expect((await unshare(id))._getStatusCode()).toBe(200);
    expect(h.rescope).not.toHaveBeenCalled();
  });

  it('pulls the share and rescopes the Space when the notebook is shared with it', async () => {
    const id = await seed([{ spaceId: SPACE_ID, permissions: ['read'] }]);
    h.findLiveById.mockResolvedValue({ id: SPACE_ID, ownerUserId: 'space-owner', members: [{ userId: 'm1' }] });

    expect((await unshare(id))._getStatusCode()).toBe(200);

    expect(h.rescope).toHaveBeenCalledExactlyOnceWith(['space-owner', 'm1'], undefined);
    const stored = await Session.collection.findOne({ _id: new mongoose.Types.ObjectId(id) });
    expect(stored?.spaces).toEqual([]);
  });
});
