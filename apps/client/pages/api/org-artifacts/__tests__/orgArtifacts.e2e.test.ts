// @vitest-environment node
/**
 * Every organization artifact route against a real replica set, for every kind of caller. How a caller signs
 * in is covered by orgArtifacts.auth.integration.test.ts, which runs the real middleware.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import mongoose, { type ClientSession } from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  Permission,
  organizationStorageLimitBytes,
  type OrgArtifactAccessResponse,
  type OrgArtifactChangeResponse,
  type OrgArtifactListResponse,
  type OrgArtifactPreviewResponse,
  type OrgArtifactReadResponse,
} from '@bike4mind/common';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../../packages/database/src/__test__/createMongoServer';
import {
  Artifact,
  ArtifactContent,
  Organization,
  OrganizationAuditEventModel,
  Project,
  Session,
  User,
} from '@bike4mind/database';
import { outsideTransaction, withTransaction } from '@bike4mind/db-core';
import { OrgArtifactModel } from '@bike4mind/database/models/content/OrgArtifactModel';
import {
  OrgArtifactRoleModel,
  orgArtifactRoleRepository,
} from '@bike4mind/database/models/content/OrgArtifactRoleModel';
import { OrgArtifactVersionModel } from '@bike4mind/database/models/content/OrgArtifactVersionModel';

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
    const chain = { routes, get: add('GET'), post: add('POST'), put: add('PUT'), delete: add('DELETE') };
    return chain;
  },
}));
const setting = vi.hoisted(() => ({ on: new Set<string>(), artifacts: true }));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({
  isFeatureEnabled: async (key: string) => key === 'EnableArtifacts' && setting.artifacts,
}));
vi.mock('@bike4mind/services/settings', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  resolveScopedSetting: async (_key: string, scope: { organizationId?: string }) => ({
    value: setting.on.has(scope.organizationId ?? ''),
  }),
}));

const { default: collection } = await import('../index');
const { default: preview } = await import('../preview');
const { default: item } = await import('../[id]/index');
const { default: undo } = await import('../[id]/undo');
const { default: restore } = await import('../[id]/restore');
const { default: access } = await import('../[id]/access');
const { default: versions } = await import('../[id]/versions');

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
type Route = { routes: Partial<Record<Method, (req: unknown, res: unknown) => Promise<unknown>>> };
type Result<T> = { status: number; data: T; message?: string; info?: Record<string, unknown> };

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

async function newArtifact(userId: string, contents: string[], extra: Record<string, unknown> = {}): Promise<string> {
  const id = `artifact-${new mongoose.Types.ObjectId()}`;
  await Artifact.create({
    id,
    type: 'html',
    title: 'Agenda',
    userId,
    version: contents.length,
    contentId: new mongoose.Types.ObjectId(),
    contentHash: 'hash',
    contentSize: 1,
    visibility: 'private',
    permissions: { canRead: [userId], canWrite: [userId], canDelete: [userId], isPublic: false },
    ...extra,
  });
  for (const [index, content] of contents.entries()) {
    await ArtifactContent.create({
      artifactId: id,
      version: index + 1,
      content,
      contentHash: `hash-${id}-${index}`,
      contentSize: content.length,
      mimeType: 'text/html',
    });
  }
  return id;
}

type World = Awaited<ReturnType<typeof seed>>;
let world: World;

/** One copy, shared by a plain member, with somebody at every level of access and several people with none. */
async function seed() {
  const [owner, manager, sharer, editor, viewer, member, outsider, admin, banned, former] = await Promise.all([
    newUser('Owner'),
    newUser('Manager'),
    newUser('Sharer'),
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
    users: [manager, sharer, editor, viewer, member, banned, former].map(asMember),
  });
  const otherOrg = await Organization.create({ name: 'Other', personal: false, userId: outsider, seats: 5, users: [] });
  const orgId = String(org._id);
  setting.artifacts = true;
  setting.on = new Set([orgId, String(otherOrg._id)]);

  const sourceId = await newArtifact(sharer, ['<h1>One</h1>', '<h1>Two</h1>']);
  const shared = await call<OrgArtifactChangeResponse>(collection, 'POST', sharer, {
    body: { artifactId: sourceId, version: 1, organizationId: orgId },
  });
  expect(shared).toMatchObject({ status: 201, data: { currentVersion: 1 } });
  const id = shared.data.id;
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
  const people = { owner, manager, sharer, editor, viewer, member, outsider, admin, banned, former };
  return { people, orgId, otherOrgId: String(otherOrg._id), id, sourceId };
}

beforeEach(async () => {
  world = await seed();
});
afterEach(async () => {
  // Not dropDatabase: the unique version index is part of what is under test.
  await Promise.all(Object.values(mongoose.connection.collections).map(collection => collection.deleteMany({})));
});

type Person = keyof World['people'];
const as = (person: Person) => world.people[person];
const update = async (person: Person, content: string, baseVersion: number, extra: Record<string, unknown> = {}) =>
  call<OrgArtifactChangeResponse>(item, 'PUT', as(person), {
    id: world.id,
    body: { artifactId: await newArtifact(as(person), [content], extra), version: 1, baseVersion },
  });
const read = (person: Person, version?: number) =>
  call<OrgArtifactReadResponse>(item, 'GET', as(person), {
    id: world.id,
    query: version ? { version: String(version) } : {},
  });
const remove = (person: Person) => call(item, 'DELETE', as(person), { id: world.id });
const counter = async (organizationId = world.orgId) =>
  (await Organization.findById(organizationId))?.currentStorageSize ?? 0;
const storedBytes = async () =>
  (await OrgArtifactVersionModel.find({ organizationId: world.orgId })).reduce((sum, row) => sum + row.contentSize, 0);

describe('who can do what', () => {
  const MANAGERS: Person[] = ['owner', 'manager', 'sharer'];
  const EDITORS: Person[] = [...MANAGERS, 'editor'];
  const VIEWERS: Person[] = [...EDITORS, 'viewer'];
  const EVERYONE: Person[] = [...VIEWERS, 'member', 'outsider', 'admin', 'banned', 'former'];

  const ACTIONS: Record<string, { allowed: Person[]; run: (person: Person) => Promise<Result<unknown>> }> = {
    read: { allowed: VIEWERS, run: person => read(person) },
    update: { allowed: EDITORS, run: person => update(person, '<p>new</p>', 1) },
    'read an earlier version': {
      allowed: EDITORS,
      run: async person => {
        expect((await update('owner', '<p>second</p>', 1)).status).toBe(200);
        return read(person, 1);
      },
    },
    undo: {
      allowed: EDITORS,
      run: async person => {
        expect((await update('owner', '<p>second</p>', 1)).status).toBe(200);
        return call(undo, 'POST', as(person), { id: world.id, body: { version: 2 } });
      },
    },
    'read access': { allowed: MANAGERS, run: person => call(access, 'GET', as(person), { id: world.id }) },
    'change access': {
      allowed: MANAGERS,
      run: person => call(access, 'PUT', as(person), { id: world.id, body: { target: 'everyone', role: 'view' } }),
    },
    'delete earlier versions': {
      allowed: MANAGERS,
      run: person => call(versions, 'DELETE', as(person), { id: world.id }),
    },
    delete: { allowed: MANAGERS, run: remove },
    restore: {
      allowed: MANAGERS,
      run: async person => {
        expect((await remove('owner')).status).toBe(204);
        return call(restore, 'POST', as(person), { id: world.id });
      },
    },
    'read a deleted copy': {
      allowed: MANAGERS,
      run: async person => {
        expect((await remove('owner')).status).toBe(204);
        return read(person);
      },
    },
  };

  for (const [name, { allowed, run }] of Object.entries(ACTIONS)) {
    it.each(EVERYONE)(`${name}: %s`, async person => {
      const { status, message } = await run(person);
      if (allowed.includes(person)) expect(status).toBeLessThan(300);
      else expect({ status, message }).toEqual({ status: 404, message: 'Artifact not found' });
    });
  }

  it.each(EVERYONE)('list: %s', async person => {
    const { status, data } = await call<OrgArtifactListResponse>(collection, 'GET', as(person));
    if (['admin', 'banned', 'former'].includes(person)) return expect(status).toBe(404);
    expect(data.items.map(row => row.id)).toEqual(VIEWERS.includes(person) ? [world.id] : []);
  });

  it.each(EVERYONE)('share with Acme and preview: %s', async person => {
    const body = { artifactId: await newArtifact(as(person), ['<p>mine</p>']), organizationId: world.orgId };
    const isMember = !['outsider', 'admin', 'banned', 'former'].includes(person);
    expect((await call(preview, 'POST', as(person), { body })).status).toBe(isMember ? 200 : 404);
    expect((await call(collection, 'POST', as(person), { body })).status).toBe(isMember ? 201 : 404);
  });

  it('answers a malformed and an unknown id like one the caller may not see', async () => {
    for (const id of ['nope', String(new mongoose.Types.ObjectId())]) {
      expect(await call(item, 'GET', as('owner'), { id })).toMatchObject({
        status: 404,
        message: 'Artifact not found',
      });
    }
  });

  it('starts someone who rejoins from "Everyone", not their old role', async () => {
    await Organization.updateOne({ _id: world.orgId }, { $push: { users: asMember(as('former')) } });
    expect((await read('former')).status).toBe(404);
    await call(access, 'PUT', as('owner'), { id: world.id, body: { target: 'everyone', role: 'view' } });
    expect((await read('former')).data.artifact.role).toBe('view');
    expect((await update('former', '<p>x</p>', 1)).status).toBe(404);
  });
});

describe('sharing', () => {
  const share = (person: Person, artifactId: string, organizationId = world.orgId) =>
    call<OrgArtifactChangeResponse>(collection, 'POST', as(person), { body: { artifactId, organizationId } });

  it("refuses somebody else's artifact, even one shared with the caller", async () => {
    const id = await newArtifact(as('owner'), ['<p>theirs</p>'], {
      permissions: { canRead: [as('sharer')], canWrite: [as('sharer')], canDelete: [], isPublic: true },
    });
    expect((await share('sharer', id)).status).toBe(404);
  });

  it('refuses a type other than HTML', async () => {
    const id = await newArtifact(as('sharer'), ['export default 1'], { type: 'react' });
    expect(await share('sharer', id)).toMatchObject({
      status: 422,
      message: 'Only HTML artifacts can be shared for now.',
    });
  });

  it("follows another organization's sharing policy", async () => {
    await Organization.updateOne({ _id: world.otherOrgId }, { $push: { users: asMember(as('sharer')) } });
    const id = await newArtifact(as('sharer'), ['<p>x</p>'], { organizationId: world.otherOrgId });
    expect((await share('sharer', id)).status).toBe(201);
    await Organization.updateOne(
      { _id: world.otherOrgId },
      { $set: { sharingPolicy: { allowPublicLinks: true, allowExternalSharing: false, allowedDomains: [] } } }
    );
    expect((await share('sharer', id)).status).toBe(403);
    const body = { artifactId: id, organizationId: world.orgId };
    expect((await call(preview, 'POST', as('sharer'), { body })).status).toBe(403);
    expect((await update('sharer', '<p>y</p>', 1, { organizationId: world.otherOrgId })).status).toBe(403);
  });

  describe('content from an organization that blocks external sharing', () => {
    const closedOrg = async () =>
      String(
        (
          await Organization.create({
            name: 'Closed',
            personal: false,
            userId: as('outsider'),
            seats: 5,
            users: [asMember(as('sharer'))],
            sharingPolicy: { allowPublicLinks: true, allowExternalSharing: false, allowedDomains: [] },
          })
        )._id
      );
    // Raw inserts: only the fields the check reads matter here.
    const insert = async (model: typeof Session | typeof Project, fields: Record<string, unknown>) => {
      const _id = new mongoose.Types.ObjectId();
      await (model as typeof Session).collection.insertOne({ _id, ...fields } as never);
      return String(_id);
    };
    const refused = async (extra: Record<string, unknown>) => {
      const body = { artifactId: await newArtifact(as('sharer'), ['<p>x</p>'], extra), organizationId: world.orgId };
      expect((await call(preview, 'POST', as('sharer'), { body })).status).toBe(403);
      expect((await call(collection, 'POST', as('sharer'), { body })).status).toBe(403);
      expect((await update('sharer', '<p>y</p>', 1, extra)).status).toBe(403);
    };

    it.each([null, new Date()])('is refused by its chat, deleted at %s', async deletedAt => {
      const organizationId = await closedOrg();
      await refused({ sessionId: await insert(Session, { organizationId, deletedAt }) });
    });

    it.each([null, new Date()])('is refused by a project its chat is in, deleted at %s', async deletedAt => {
      const sessionId = await insert(Session, { deletedAt: null });
      await insert(Project, { organizationId: await closedOrg(), sessionIds: [sessionId], deletedAt });
      await refused({ sessionId });
    });

    it.each([null, new Date()])('is refused by its project, deleted at %s', async deletedAt => {
      const organizationId = await closedOrg();
      await refused({ projectId: await insert(Project, { organizationId, sessionIds: [], deletedAt }) });
    });

    it('is shared when its chat belongs to nobody else', async () => {
      const sessionId = await insert(Session, { organizationId: world.orgId, deletedAt: null });
      expect((await share('sharer', await newArtifact(as('sharer'), ['<p>x</p>'], { sessionId }))).status).toBe(201);
    });

    it.each([null, new Date()])('refuses a temporary chat, deleted at %s', async deletedAt => {
      await refused({ sessionId: await insert(Session, { retentionMode: 'temporary', deletedAt }) });
    });
  });

  it('refuses a copy too large to send back', async () => {
    const id = await newArtifact(as('sharer'), [`<p>${'x'.repeat(5_000_001)}</p>`]);
    expect(await share('sharer', id)).toMatchObject({
      status: 422,
      message: 'This artifact is too large to share. The limit is 5 MB.',
    });
  });

  it('stores the cleaned page and says what was left out, with nothing about the original', async () => {
    const id = await newArtifact(as('sharer'), [
      '<p>Hi</p><script>alert(1)</script><img src="https://example.com/a.png">',
    ]);
    const body = { artifactId: id, organizationId: world.orgId };
    const shown = await call<OrgArtifactPreviewResponse>(preview, 'POST', as('sharer'), { body });
    expect(shown.data.notes).toEqual({ interactive: true, missingImages: 1, missingStyles: 0, oversizedStyles: 0 });

    const { data } = await share('sharer', id);
    const [copy, stored] = await Promise.all([
      OrgArtifactModel.findById(data.id).lean(),
      OrgArtifactVersionModel.findOne({ orgArtifactId: data.id }).lean(),
    ]);
    expect(stored?.content).toContain('Hi');
    expect(stored?.content).not.toMatch(/alert|example\.com/);
    expect(JSON.stringify([copy, stored])).not.toContain(id);
    expect(copy?.everyoneRole).toBeNull();
  });

  it('refuses a copy over the storage limit and charges what it stores', async () => {
    expect(await counter()).toBe(await storedBytes());
    await Organization.updateOne({ _id: world.orgId }, { $set: { currentStorageSize: Number.MAX_SAFE_INTEGER } });
    const id = await newArtifact(as('sharer'), ['<p>x</p>']);
    expect((await share('sharer', id)).status).toBe(400);
    expect(await OrgArtifactModel.countDocuments()).toBe(1);
  });

  it('records who did what, by id only', async () => {
    await update('editor', '<p>secret words</p>', 1);
    const events = await OrganizationAuditEventModel.find({ organizationId: world.orgId }).sort({ _id: 1 }).lean();
    expect(events.map(event => event.action)).toEqual([
      'org_artifact.shared',
      ...Array(4).fill('org_artifact.access_changed'),
      'org_artifact.updated',
    ]);
    expect(events.at(-1)).toMatchObject({ actorUserId: as('editor'), targetId: `${world.id}:version:2` });
    expect(JSON.stringify(events)).not.toMatch(/secret|Agenda/);
  });
});

describe('updating', () => {
  it('refuses an update over a version the caller has not seen, and names who replaced it', async () => {
    expect((await update('editor', '<p>theirs</p>', 1)).data.currentVersion).toBe(2);
    expect(await update('sharer', '<p>mine</p>', 1)).toMatchObject({
      status: 409,
      message: 'Editor updated this while you were choosing. Check their version first.',
      info: { errorCode: 'org_artifact_version_replaced', currentVersion: 2, updatedBy: { name: 'Editor' } },
    });
    expect((await read('viewer')).data.document.html).toContain('theirs');
  });

  it('lets exactly one of two simultaneous updates through', async () => {
    const results = await Promise.all([update('editor', '<p>a</p>', 1), update('sharer', '<p>b</p>', 1)]);
    expect(results.map(result => result.status).sort()).toEqual([200, 409]);
    expect(await OrgArtifactVersionModel.countDocuments({ orgArtifactId: world.id })).toBe(2);
    expect(await counter()).toBe(await storedBytes());
  });

  it("refuses somebody else's artifact, including the one the copy came from", async () => {
    const body = { artifactId: world.sourceId, version: 2, baseVersion: 1 };
    expect((await call(item, 'PUT', as('editor'), { id: world.id, body })).status).toBe(404);
  });

  it('undoes the latest update only, and only while it is current', async () => {
    await update('editor', '<p>second</p>', 1);
    const undone = await call<OrgArtifactChangeResponse>(undo, 'POST', as('editor'), {
      id: world.id,
      body: { version: 2 },
    });
    expect(undone.data.currentVersion).toBe(3);
    expect((await read('viewer')).data.document.html).toContain('One');
    expect(await call(undo, 'POST', as('editor'), { id: world.id, body: { version: 2 } })).toMatchObject({
      status: 409,
      message: "Editor updated this again, so it can't be undone.",
    });
  });

  it('keeps 20 versions and gives back the bytes of the rest', async () => {
    for (let base = 1; base <= 21; base++) expect((await update('editor', `<p>${base}</p>`, base)).status).toBe(200);
    const kept = await OrgArtifactVersionModel.find({ orgArtifactId: world.id }).sort({ version: 1 }).lean();
    expect(kept.map(row => row.version)).toEqual(Array.from({ length: 20 }, (_, index) => index + 3));
    expect(await counter()).toBe(await storedBytes());
  });

  it('deletes earlier versions for good and keeps the current one', async () => {
    await update('editor', '<p>second</p>', 1);
    expect((await call(versions, 'DELETE', as('sharer'), { id: world.id })).data).toEqual({ deleted: 1 });
    expect((await read('editor', 1)).status).toBe(404);
    expect((await read('viewer')).data.version).toBe(2);
    expect(await counter()).toBe(await storedBytes());
    expect((await call(undo, 'POST', as('editor'), { id: world.id, body: { version: 2 } })).status).toBe(409);
  });
});

describe('in a full organization', () => {
  it('refuses an update but still undoes one', async () => {
    await update('editor', '<p>second</p>', 1);
    await Organization.updateOne({ _id: world.orgId }, { $set: { currentStorageSize: Number.MAX_SAFE_INTEGER } });
    expect((await update('editor', '<p>third</p>', 2)).status).toBe(400);
    expect((await call(undo, 'POST', as('editor'), { id: world.id, body: { version: 2 } })).status).toBe(200);
  });

  it('counts only the difference when a new version replaces the oldest', async () => {
    for (let base = 1; base < 20; base++) await update('editor', `<p>${'x'.repeat(100)}</p>`, base);
    await OrgArtifactVersionModel.updateOne({ orgArtifactId: world.id, version: 1 }, { $set: { contentSize: 10_000 } });
    const limit = organizationStorageLimitBytes((await Organization.findById(world.orgId))!);
    await Organization.updateOne({ _id: world.orgId }, { $set: { currentStorageSize: limit } });
    expect((await update('editor', '<p>next</p>', 20)).status).toBe(200);
    expect(await counter()).toBeLessThan(limit - 9_000);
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
      await OrgArtifactRoleModel.find({ orgArtifactId: world.id }).lean();
      if (attempts === 1) result = await outsideTransaction(change);
      await ending(session);
    });
    return { attempts, status: result?.status };
  };

  it('a restore does not outlive the organization', async () => {
    await remove('owner');
    const { attempts, status } = await during(
      async () => {
        await orgArtifactRoleRepository.endForDeletedOrganization(world.orgId, as('owner'));
        await Organization.updateOne({ _id: world.orgId, deletedAt: null }, { $set: { deletedAt: new Date() } });
      },
      () => call(restore, 'POST', as('owner'), { id: world.id })
    );
    expect({ attempts, status }).toEqual({ attempts: 2, status: 204 });
    expect((await OrgArtifactModel.findById(world.id).lean())?.deletedAt).not.toBeNull();
  });

  it.each<[string, () => Promise<Result<unknown>>]>([
    ['delete', () => remove('sharer')],
    ['delete earlier versions', () => call(versions, 'DELETE', as('sharer'), { id: world.id })],
    ['update', () => update('sharer', '<p>late</p>', 1)],
  ])('%s and a revoked role never both use the old state', async (_name, change) => {
    const { attempts, status } = await during(
      session => orgArtifactRoleRepository.holdOrganization(world.orgId, session),
      change
    );
    expect(status).toBeLessThan(300);
    expect(attempts).toBe(2);
  });
});

describe('access', () => {
  const change = (person: Person, body: unknown) => call(access, 'PUT', as(person), { id: world.id, body });

  it('lists every member by name, without contact details', async () => {
    const { data } = await call<OrgArtifactAccessResponse>(access, 'GET', as('sharer'), { id: world.id });
    const byName = new Map(data.members.map(member => [member.name, member]));
    expect(byName.get('Owner')).toMatchObject({ role: null, alwaysManages: true });
    expect(byName.get('Manager')).toMatchObject({ alwaysManages: true });
    expect(byName.get('Sharer')).toMatchObject({ role: 'manage', alwaysManages: false });
    expect(byName.get('Member')).toMatchObject({ role: null, alwaysManages: false });
    expect(byName.has('Former')).toBe(false);
    for (const member of data.members)
      expect(Object.keys(member).sort()).toEqual(['alwaysManages', 'id', 'name', 'role']);
  });

  it('refuses someone outside the organization, an owner or manager, and everyone managing', async () => {
    expect((await change('sharer', { target: 'member', userId: as('outsider'), role: 'view' })).status).toBe(400);
    expect((await change('sharer', { target: 'member', userId: as('owner'), role: 'view' })).status).toBe(400);
    expect((await change('sharer', { target: 'everyone', role: 'manage' })).status).toBe(422);
  });

  it('takes access away at once', async () => {
    await change('sharer', { target: 'member', userId: as('viewer'), role: null });
    expect((await read('viewer')).status).toBe(404);
  });

  it('does not count as an update', async () => {
    const before = (await read('viewer')).data.artifact;
    const updatedAt = async () => (await OrgArtifactModel.findById(world.id).lean())?.updatedAt;
    const unchanged = await updatedAt();
    await change('sharer', { target: 'everyone', role: 'edit' });
    expect((await read('viewer')).data.artifact).toEqual({ ...before, role: 'edit' });
    expect(await updatedAt()).toEqual(unchanged);
  });
});

describe('deleting', () => {
  it('can be restored for 30 days, with the same access', async () => {
    await remove('sharer');
    expect((await read('viewer')).status).toBe(404);
    const deleted = await call<OrgArtifactListResponse>(collection, 'GET', as('sharer'), {
      query: { deleted: 'true' },
    });
    expect(deleted.data.items.map(row => row.id)).toEqual([world.id]);
    const forViewer = await call<OrgArtifactListResponse>(collection, 'GET', as('viewer'), {
      query: { deleted: 'true' },
    });
    expect(forViewer.data.items).toEqual([]);
    expect((await call(restore, 'POST', as('sharer'), { id: world.id })).status).toBe(204);
    expect((await read('viewer')).status).toBe(200);
  });

  it('is gone after 30 days, before the clean-up reaches it', async () => {
    await remove('sharer');
    await OrgArtifactModel.updateOne(
      { _id: world.id },
      { $set: { deletedAt: new Date(Date.now() - 31 * 86_400_000) } }
    );
    expect((await call(restore, 'POST', as('owner'), { id: world.id })).status).toBe(404);
    expect((await read('owner')).status).toBe(404);
    const deleted = await call<OrgArtifactListResponse>(collection, 'GET', as('owner'), { query: { deleted: 'true' } });
    expect(deleted.data.items).toEqual([]);
  });

  it('ends for everyone when the organization is deleted', async () => {
    await Organization.updateOne({ _id: world.orgId }, { $set: { deletedAt: new Date() } });
    for (const person of ['owner', 'sharer', 'viewer'] as const) expect((await read(person)).status).toBe(404);
  });
});

describe('while sharing is off', () => {
  it.each([
    ['the organization', () => setting.on.delete(world.orgId)],
    ['artifacts', () => void (setting.artifacts = false)],
  ])('is read-only when turned off for %s', async (_name, turnOff) => {
    expect((await update('editor', '<p>second</p>', 1)).status).toBe(200);
    turnOff();
    const shown = await read('viewer');
    expect(shown).toMatchObject({ status: 200, data: { isSharingOn: false } });

    const off = { status: 403, message: 'Sharing is turned off for Acme. You can still read this.' };
    expect(await update('editor', '<p>third</p>', 2)).toMatchObject(off);
    expect(await call(undo, 'POST', as('editor'), { id: world.id, body: { version: 2 } })).toMatchObject(off);
    const grant = { target: 'member', userId: as('member'), role: 'view' };
    expect(await call(access, 'PUT', as('sharer'), { id: world.id, body: grant })).toMatchObject(off);
    const id = await newArtifact(as('sharer'), ['<p>x</p>']);
    const body = { artifactId: id, organizationId: world.orgId };
    expect((await call(collection, 'POST', as('sharer'), { body })).status).toBe(404);
    expect((await call(preview, 'POST', as('sharer'), { body })).status).toBe(404);

    // Managers can still take things back.
    const lower = { target: 'member', userId: as('editor'), role: 'view' };
    expect((await call(access, 'PUT', as('sharer'), { id: world.id, body: lower })).status).toBe(204);
    expect((await call(undo, 'POST', as('sharer'), { id: world.id, body: { version: 2 } })).status).toBe(200);
    expect((await remove('sharer')).status).toBe(204);
    expect((await call(restore, 'POST', as('sharer'), { id: world.id })).status).toBe(204);
  });

  it('lists existing copies, and is a 404 for someone with nothing to read', async () => {
    setting.on.clear();
    const { data } = await call<OrgArtifactListResponse>(collection, 'GET', as('viewer'));
    expect(data.organizations).toEqual([]);
    expect(data.items).toHaveLength(1);
    expect((await call(collection, 'GET', as('member'))).status).toBe(404);
  });

  it('keeps the list for someone whose only copy is deleted but can be restored', async () => {
    await remove('sharer');
    setting.on.clear();
    const { status, data } = await call<OrgArtifactListResponse>(collection, 'GET', as('sharer'));
    expect({ status, items: data.items }).toEqual({ status: 200, items: [] });
    expect((await call(collection, 'GET', as('viewer'))).status).toBe(404);

    await OrgArtifactModel.updateOne(
      { _id: world.id },
      { $set: { deletedAt: new Date(Date.now() - 31 * 86_400_000) } }
    );
    expect((await call(collection, 'GET', as('sharer'))).status).toBe(404);
  });
});

it('leaves no role behind for a former member', async () => {
  expect(await OrgArtifactRoleModel.countDocuments({ userId: as('former') })).toBe(0);
});
