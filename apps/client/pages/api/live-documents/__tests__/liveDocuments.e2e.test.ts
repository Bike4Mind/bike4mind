// @vitest-environment node
/**
 * Every document route against a real replica set, for every kind of caller. How a caller signs in is covered
 * by liveDocuments.auth.integration.test.ts, which runs the real middleware.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import mongoose, { type ClientSession } from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  Permission,
  type LiveDocumentAccessResponse,
  type LiveDocumentCreateResponse,
  type LiveDocumentListResponse,
  type LiveDocumentReadResponse,
} from '@bike4mind/common';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../../packages/database/src/__test__/createMongoServer';
import { Organization, OrganizationAuditEventModel, User } from '@bike4mind/database';
import { outsideTransaction, withTransaction } from '@bike4mind/db-core';
import { LiveDocumentModel } from '@bike4mind/database/models/content/LiveDocumentModel';
import { LiveDocumentRoleModel } from '@bike4mind/database/models/content/LiveDocumentRoleModel';
import { orgArtifactRoleRepository } from '@bike4mind/database/models/content/OrgArtifactRoleModel';
import { holdOrganization } from '@bike4mind/database/models/content/organizationHold';
import {
  cleanupLiveDocuments,
  eraseLiveDocument,
  expiredLiveDocumentFilter,
} from '@bike4mind/server-utils/liveDocuments/cleanup';
import { Subscription } from '@bike4mind/server-utils/models/Subscription';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    type Handler = (req: unknown, res: unknown) => unknown;
    const routes: Record<string, Handler> = {};
    const add =
      (method: string) =>
      (...handlers: Handler[]) => {
        routes[method] = handlers[handlers.length - 1]!;
        return chain;
      };
    const chain = {
      routes,
      get: add('GET'),
      post: add('POST'),
      put: add('PUT'),
      patch: add('PATCH'),
      delete: add('DELETE'),
    };
    return chain;
  },
}));
const setting = vi.hoisted(() => ({ on: new Set<string>() }));
vi.mock('@bike4mind/services/settings', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  resolveScopedSetting: async (key: string, scope: { organizationId?: string }) => ({
    value: key === 'EnableLiveDocuments' && setting.on.has(scope.organizationId ?? ''),
  }),
}));
// Plan price ids come from per-stage env vars, so the paid plan is a fixture.
vi.mock('@bike4mind/server-utils/lib/userSubscriptions/constants', async orig => {
  const actual = await orig<{ TEAM_PLAN: object }>();
  return { ...actual, TEAM_PLAN: { ...actual.TEAM_PLAN, priceId: 'price_team' } };
});

const { default: collection } = await import('../index');
const { default: item } = await import('../[id]/index');
const { default: access } = await import('../[id]/access');
const { default: restore } = await import('../[id]/restore');

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type Route = { routes: Partial<Record<Method, (req: unknown, res: unknown) => Promise<unknown>>> };
type Result<T> = { status: number; data: T; message?: string; info?: Record<string, unknown> };

const DAY_MS = 86_400_000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);

let replSet: MongoMemoryReplSet;
beforeAll(async () => {
  replSet = await createMongoReplSet();
  await mongoose.connect(replSet.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await replSet?.stop();
});

const requestLogger = { withMetadata: () => ({ info: () => undefined }) };

async function call<T = unknown>(
  route: unknown,
  method: Method,
  userId: string,
  { id, body, query }: { id?: string; body?: unknown; query?: Record<string, string> } = {}
): Promise<Result<T>> {
  const { req, res } = createMocks({ method, query: { ...query, ...(id ? { id } : {}) }, body: body as never });
  Object.assign(req, { user: await User.findById(userId), logger: requestLogger });
  try {
    await (route as Route).routes[method]!(req, res);
  } catch (error) {
    const { statusCode, message, additionalInfo } = error as {
      statusCode?: number;
      message: string;
      additionalInfo?: Record<string, unknown>;
    };
    if (statusCode === undefined && (error as Error).name !== 'ZodError') throw error;
    return { status: statusCode ?? 422, data: undefined as T, message, info: additionalInfo };
  }
  const raw = res._getData();
  return { status: res._getStatusCode(), data: (raw === '' ? undefined : JSON.parse(raw)) as T };
}

const newUser = async (name: string, extra: Record<string, unknown> = {}) =>
  String(
    (
      await User.create({
        name,
        username: `${name}-${new mongoose.Types.ObjectId()}`,
        password: null,
        hasUsablePassword: false,
        ...extra,
      })
    )._id
  );
const asMember = (userId: string) => ({ userId, permissions: [Permission.read] });

const subscribe = (ownerType: 'Organization' | 'User', ownerId: string) =>
  Subscription.create({
    subscriptionId: `sub_${ownerId}`,
    ownerType,
    ownerId,
    priceId: 'price_team',
    status: 'active',
    source: 'stripe',
    quantity: 1,
    periodStartsAt: daysAgo(10),
    periodEndsAt: daysAgo(-20),
  });

type World = Awaited<ReturnType<typeof seed>>;
type Person = keyof World['people'];
let world: World;
const as = (person: Person) => world.people[person];

/** One document, made by a plain member, with somebody at every level of access and several people with none. */
async function seed() {
  const [owner, manager, creator, editor, viewer, member, outsider, admin, banned, former] = await Promise.all([
    newUser('Owner'),
    newUser('Manager'),
    newUser('Creator'),
    newUser('Editor'),
    newUser('Viewer'),
    newUser('Member'),
    newUser('Outsider'),
    newUser('Admin', { isAdmin: true }),
    newUser('Banned', { isBanned: true }),
    newUser('Former'),
  ]);
  const org = await Organization.create({
    name: 'Acme',
    personal: false,
    userId: owner,
    seats: 20,
    adminUserIds: [manager],
    users: [manager, creator, editor, viewer, member, banned, former].map(asMember),
  });
  const otherOrg = await Organization.create({ name: 'Other', personal: false, userId: outsider, seats: 5, users: [] });
  const orgId = String(org._id);
  const otherOrgId = String(otherOrg._id);
  setting.on = new Set([orgId, otherOrgId]);
  await Promise.all([subscribe('Organization', orgId), subscribe('Organization', otherOrgId)]);

  const created = await call<LiveDocumentCreateResponse>(collection, 'POST', creator, {
    body: { organizationId: orgId, title: 'Agenda' },
  });
  expect(created.status).toBe(201);
  const { id } = created.data;
  for (const [userId, role] of [
    [editor, 'edit'],
    [viewer, 'view'],
    [banned, 'manage'],
    [former, 'manage'],
  ]) {
    const granted = await call(access, 'PUT', owner, { id, body: { target: 'member', userId, role } });
    expect(granted.status).toBe(204);
  }
  await Organization.updateOne({ _id: orgId }, { $pull: { users: { userId: former } } });
  await orgArtifactRoleRepository.deleteForDepartedMember(orgId, former);
  const people = { owner, manager, creator, editor, viewer, member, outsider, admin, banned, former };
  return { people, orgId, otherOrgId, id };
}

beforeEach(async () => {
  vi.stubEnv('B4M_SELF_HOST', '');
  world = await seed();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  // Not dropDatabase: the unique role index is part of what is under test.
  await Promise.all(Object.values(mongoose.connection.collections).map(rows => rows.deleteMany({})));
});

const read = (person: Person) => call<LiveDocumentReadResponse>(item, 'GET', as(person), { id: world.id });
const rename = (person: Person, title = 'Renamed') =>
  call(item, 'PATCH', as(person), { id: world.id, body: { title } });
const remove = (person: Person) => call(item, 'DELETE', as(person), { id: world.id });
const bringBack = (person: Person) => call(restore, 'POST', as(person), { id: world.id });
const readAccess = (person: Person) => call<LiveDocumentAccessResponse>(access, 'GET', as(person), { id: world.id });
const setEveryone = (person: Person, role: string | null) =>
  call(access, 'PUT', as(person), { id: world.id, body: { target: 'everyone', role } });
const setMember = (person: Person, target: Person, role: string | null) =>
  call(access, 'PUT', as(person), { id: world.id, body: { target: 'member', userId: as(target), role } });
const list = (person: Person, query: Record<string, string> = {}) =>
  call<LiveDocumentListResponse>(collection, 'GET', as(person), { query });
const create = (person: Person, organizationId = world.orgId) =>
  call<LiveDocumentCreateResponse>(collection, 'POST', as(person), { body: { organizationId, title: 'New' } });
const stored = () => LiveDocumentModel.findById(world.id).lean();
const lapsePlan = () => Subscription.deleteMany({ ownerId: world.orgId });

const EVERYONE: Person[] = [
  'owner',
  'manager',
  'creator',
  'editor',
  'viewer',
  'member',
  'outsider',
  'admin',
  'banned',
  'former',
];
const MANAGERS: Person[] = ['owner', 'manager', 'creator'];

describe('who can do what', () => {
  const ACTIONS: { name: string; allowed: Person[]; run: (person: Person) => Promise<Result<unknown>> }[] = [
    { name: 'read', allowed: [...MANAGERS, 'editor', 'viewer'], run: read },
    { name: 'rename', allowed: [...MANAGERS, 'editor'], run: person => rename(person) },
    { name: 'read access', allowed: MANAGERS, run: readAccess },
    { name: 'change access', allowed: MANAGERS, run: person => setEveryone(person, 'view') },
    { name: 'delete', allowed: MANAGERS, run: remove },
  ];
  const cases = ACTIONS.flatMap(action => EVERYONE.map(person => ({ ...action, person })));

  it.each(cases)('$name as $person', async ({ allowed, run, person }) => {
    const before = await stored();
    const result = await run(person);
    if (allowed.includes(person)) {
      expect(result.status).toBeLessThan(300);
      return;
    }
    expect(result).toMatchObject({ status: 404, message: 'Document not found' });
    expect(await stored()).toEqual(before);
  });

  it.each(EVERYONE)('restore as %s', async person => {
    await remove('owner');
    const result = await bringBack(person);
    const allowed = MANAGERS.includes(person);
    expect(result.status).toBe(allowed ? 204 : 404);
    expect((await stored())?.deletedAt === null).toBe(allowed);
  });

  it.each(EVERYONE)('create as %s', async person => {
    const result = await create(person);
    const allowed = !['outsider', 'admin', 'banned', 'former'].includes(person);
    expect(result.status).toBe(allowed ? 201 : 404);
    expect(await LiveDocumentModel.countDocuments({ organizationId: world.orgId })).toBe(allowed ? 2 : 1);
  });

  it.each(EVERYONE)('list as %s', async person => {
    const result = await list(person);
    if (['admin', 'banned', 'former'].includes(person)) return expect(result.status).toBe(404);
    const canRead = [...MANAGERS, 'editor', 'viewer'].includes(person);
    expect(result.data.items.map(row => row.id)).toEqual(canRead ? [world.id] : []);
    expect(result.data.organizations.map(row => row.id)).toEqual([
      person === 'outsider' ? world.otherOrgId : world.orgId,
    ]);
  });

  it('answers a missing or malformed id the same way as one with no access', async () => {
    for (const id of [String(new mongoose.Types.ObjectId()), 'not-an-id']) {
      expect(await call(item, 'GET', as('owner'), { id })).toMatchObject({
        status: 404,
        message: 'Document not found',
      });
    }
  });
});

describe('creating', () => {
  it('starts with no access for everyone else, and the creator managing', async () => {
    const { data } = await create('member');
    const { data: people } = await call<LiveDocumentAccessResponse>(access, 'GET', as('member'), { id: data.id });
    expect(people.everyoneRole).toBeNull();
    expect((await call(item, 'GET', as('viewer'), { id: data.id })).status).toBe(404);
    expect((await call(item, 'GET', as('owner'), { id: data.id })).status).toBe(200);
  });

  it('refuses extra fields and an empty title', async () => {
    const organizationId = world.orgId;
    for (const body of [
      { organizationId, title: ' ' },
      { organizationId, title: 'New', everyoneRole: 'edit' },
      { organizationId, title: 'New', createdBy: as('owner') },
    ]) {
      expect((await call(collection, 'POST', as('member'), { body })).status).toBe(422);
    }
  });

  it('never moves a document to another organization', async () => {
    await LiveDocumentModel.updateOne({ _id: world.id }, { $set: { organizationId: world.otherOrgId } });
    expect((await stored())?.organizationId).toBe(world.orgId);
  });
});

describe('access', () => {
  it('opens to everyone in the organization, and to nobody else', async () => {
    await setEveryone('creator', 'edit');
    expect((await rename('member')).status).toBe(204);
    for (const person of ['outsider', 'admin', 'banned', 'former'] as const) {
      expect((await read(person)).status).toBe(404);
    }
  });

  it('takes access away at once', async () => {
    expect((await setMember('creator', 'editor', null)).status).toBe(204);
    expect((await read('editor')).status).toBe(404);
  });

  it('refuses people outside the organization, an owner or manager, and everyone managing', async () => {
    expect((await setMember('creator', 'outsider', 'view')).status).toBe(400);
    expect((await setMember('creator', 'former', 'view')).status).toBe(400);
    expect((await setMember('creator', 'manager', 'view')).status).toBe(400);
    expect((await setEveryone('creator', 'manage')).status).toBe(422);
  });

  it('does not count as an edit, and renaming and restoring do', async () => {
    const before = (await stored())!.updatedAt;
    await setEveryone('creator', 'view');
    await remove('creator');
    expect((await stored())!.updatedAt).toEqual(before);
    await bringBack('creator');
    const restored = (await stored())!.updatedAt;
    expect(restored.getTime()).toBeGreaterThan(before.getTime());
    await rename('creator');
    expect((await stored())!.updatedAt.getTime()).toBeGreaterThan(restored.getTime());
  });

  it('starts from the everyone role again for someone who leaves and rejoins', async () => {
    await Organization.updateOne({ _id: world.orgId }, { $push: { users: asMember(as('former')) } });
    expect((await read('former')).status).toBe(404);
    await setEveryone('creator', 'view');
    expect((await read('former')).data.document.role).toBe('view');
  });

  it('records each change in the organization audit trail', async () => {
    await rename('editor');
    await setEveryone('creator', 'view');
    await remove('creator');
    await bringBack('creator');
    const events = await OrganizationAuditEventModel.find({ action: /^live_document\./ })
      .sort({ _id: 1 })
      .lean();
    expect(events.slice(-4).map(event => [event.action, event.targetId])).toEqual([
      ['live_document.renamed', world.id],
      ['live_document.access_changed', `${world.id}:everyone:view`],
      ['live_document.deleted', world.id],
      ['live_document.restored', world.id],
    ]);
    expect(events[0]?.action).toBe('live_document.created');
  });
});

describe('without a paid plan', () => {
  it('stays readable, and names the plan as the reason', async () => {
    await lapsePlan();
    expect((await read('viewer')).data.status).toBe('plan_required');
    expect((await list('member')).data.organizations).toEqual([
      { id: world.orgId, name: 'Acme', status: 'plan_required' },
    ]);
  });

  it.each([
    ['create', () => create('member')],
    ['rename', () => rename('editor')],
    ['open to everyone', () => setEveryone('creator', 'view')],
    ['give one person more', () => setMember('creator', 'viewer', 'edit')],
  ])('refuses to %s', async (_name, run) => {
    await lapsePlan();
    expect(await run()).toMatchObject({ status: 403, info: { errorCode: 'live_documents_plan_required' } });
  });

  it('still takes access away, deletes and restores', async () => {
    await lapsePlan();
    expect((await setMember('creator', 'editor', 'view')).status).toBe(204);
    expect((await setMember('creator', 'viewer', null)).status).toBe(204);
    expect((await remove('creator')).status).toBe(204);
    expect((await bringBack('creator')).status).toBe(204);
  });

  it("does not accept a member's own plan in place of the organization's", async () => {
    await lapsePlan();
    await subscribe('User', as('creator'));
    expect((await create('creator')).status).toBe(403);
  });

  it('needs no plan on a self-hosted install', async () => {
    await lapsePlan();
    vi.stubEnv('B4M_SELF_HOST', 'true');
    expect((await create('member')).status).toBe(201);
  });
});

describe('while documents are turned off', () => {
  beforeEach(() => setting.on.clear());

  it('keeps existing documents readable and refuses changes', async () => {
    expect((await read('viewer')).data.status).toBe('turned_off');
    expect(await rename('editor')).toMatchObject({ status: 403, info: { errorCode: 'live_documents_off' } });
    expect((await setEveryone('creator', 'view')).status).toBe(403);
    expect((await setMember('creator', 'viewer', null)).status).toBe(204);
  });

  it('is a 404 to create in, and to list for someone with nothing to read', async () => {
    expect((await create('owner')).status).toBe(404);
    expect((await list('member')).status).toBe(404);
    expect((await list('viewer')).data).toMatchObject({ organizations: [], items: [{ id: world.id }] });
  });

  it('keeps the list for someone whose only document can still be restored', async () => {
    await remove('creator');
    expect((await list('creator')).data.items).toEqual([]);
    expect((await list('creator', { deleted: 'true' })).data.items.map(row => row.id)).toEqual([world.id]);
    expect((await list('viewer')).status).toBe(404);
  });

  it('answers a page past the end with an empty page', async () => {
    expect(await list('viewer', { page: '2' })).toMatchObject({ status: 200, data: { items: [], hasMore: false } });
    expect(await list('creator', { deleted: 'true' })).toMatchObject({ status: 200, data: { items: [] } });
  });
});

describe('deleting', () => {
  it('can be restored for 30 days, with the same access', async () => {
    await remove('creator');
    expect((await read('viewer')).status).toBe(404);
    expect((await list('viewer', { deleted: 'true' })).data.items).toEqual([]);
    expect((await bringBack('creator')).status).toBe(204);
    expect((await read('viewer')).status).toBe(200);
  });

  it('is gone after 30 days, before the clean-up reaches it', async () => {
    await remove('creator');
    await LiveDocumentModel.updateOne({ _id: world.id }, { $set: { deletedAt: daysAgo(31) } });
    expect((await bringBack('owner')).status).toBe(404);
    expect((await read('owner')).status).toBe(404);
    expect((await list('owner', { deleted: 'true' })).data.items).toEqual([]);
  });

  it('is erased with its roles by the clean-up, and one that can be restored is kept', async () => {
    const kept = (await create('creator')).data.id;
    await call(item, 'DELETE', as('creator'), { id: kept });
    await remove('creator');
    await LiveDocumentModel.updateOne({ _id: world.id }, { $set: { deletedAt: daysAgo(31) } });
    expect(await cleanupLiveDocuments()).toEqual({ erased: 1, failed: 0 });
    expect(await LiveDocumentModel.distinct('_id')).toEqual([new mongoose.Types.ObjectId(kept)]);
    expect(await LiveDocumentRoleModel.distinct('documentId')).toEqual([kept]);
  });

  it('is not erased if it was restored or edited after the clean-up listed it', async () => {
    const erase = (stillMatches: Parameters<typeof eraseLiveDocument>[1]) =>
      withTransaction(session => eraseLiveDocument(world.id, stillMatches, session));
    const roles = await LiveDocumentRoleModel.countDocuments({ documentId: world.id });
    expect(roles).toBeGreaterThan(0);
    expect(await erase({ deletedAt: { $lt: daysAgo(30), $type: 'date' } })).toBe(false);
    expect(await erase(expiredLiveDocumentFilter(world.orgId, daysAgo(1)))).toBe(false);
    expect(await stored()).not.toBeNull();
    expect(await LiveDocumentRoleModel.countDocuments({ documentId: world.id })).toBe(roles);
  });
});

describe('running at the same time as something that ends access', () => {
  /** Runs `change` in the middle of `ending`, after both have read the state from before. */
  const during = async (
    ending: (session: ClientSession) => Promise<unknown>,
    change: () => Promise<Result<unknown>>
  ) => {
    let attempts = 0;
    let result: Result<unknown> | undefined;
    await withTransaction(async session => {
      attempts += 1;
      await LiveDocumentRoleModel.find({ documentId: world.id }).lean();
      if (attempts === 1) result = await outsideTransaction(change);
      await ending(session);
    });
    return { attempts, status: result?.status };
  };

  it('a restore does not outlive the organization', async () => {
    await remove('owner');
    const outcome = await during(
      async () => {
        await orgArtifactRoleRepository.endForDeletedOrganization(world.orgId, as('owner'));
        await Organization.updateOne({ _id: world.orgId, deletedAt: null }, { $set: { deletedAt: new Date() } });
      },
      () => bringBack('owner')
    );
    expect(outcome).toEqual({ attempts: 2, status: 204 });
    expect((await stored())?.deletedAt).not.toBeNull();
    expect((await read('owner')).status).toBe(404);
  });

  it.each<[string, () => Promise<Result<unknown>>]>([
    ['create', () => create('member')],
    ['rename', () => rename('editor')],
    ['delete', () => remove('creator')],
    ['access change', () => setEveryone('creator', 'edit')],
  ])('a %s makes a change to the membership start over', async (_name, change) => {
    const { attempts, status } = await during(session => holdOrganization(world.orgId, session), change);
    expect(status).toBeLessThan(300);
    expect(attempts).toBe(2);
  });

  it.each<[string, Person, () => Promise<Result<unknown>>]>([
    ['rename', 'editor', () => rename('editor')],
    ['access change', 'creator', () => setEveryone('creator', 'edit')],
  ])('a %s that waited for a role to be removed is refused', async (_name, person, change) => {
    const before = await stored();
    let waiting: Promise<Result<unknown>> | undefined;
    await withTransaction(async session => {
      await LiveDocumentRoleModel.deleteOne({ documentId: world.id, userId: as(person) }).session(session);
      await holdOrganization(world.orgId, session);
      waiting ??= outsideTransaction(change);
      // Long enough for the change to read the role that is about to go.
      await new Promise(resolve => setTimeout(resolve, 200));
    });
    expect([403, 404]).toContain((await waiting)?.status);
    expect(await stored()).toMatchObject({ title: before!.title, everyoneRole: before!.everyoneRole });
  });
});
