import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import mongoose from 'mongoose';
// createMongoServer is not exported from the package barrel / dist; deep-import the source.
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';
import {
  DataLakeAccessGrantModel,
  DataLakeModel,
  Organization,
  dataLakeAccessGrantRepository,
  dataLakeRepository,
  adminSettingsRepository,
} from '@bike4mind/database';
import { resolvePanelLakes } from './resolvePanelLakes';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const followed = vi.hoisted(() => ({ ids: undefined as string[] | undefined }));
vi.mock('./resolveCallerFollowedLakeIds', () => ({ resolveCallerFollowedLakeIds: async () => followed.ids }));

const A = new mongoose.Types.ObjectId().toString();
const B = new mongoose.Types.ObjectId().toString();
const C = new mongoose.Types.ObjectId().toString();
const KEY = 'acme-premium';

type PanelRequest = Parameters<typeof resolvePanelLakes>[0];
const reqOf = (id: string, opts: { isAdmin?: boolean; tags?: string[]; keys?: string[] } = {}) =>
  ({
    user: { id, tags: opts.tags ?? [], isAdmin: !!opts.isAdmin },
    entitlements: opts.keys ?? [],
    logger: { warn: vi.fn() },
  }) as unknown as PanelRequest;

let server: Awaited<ReturnType<typeof createMongoServer>>;
const ids: Record<string, string> = {};

const seedLake = async (name: string, createdByUserId: string, extra: Record<string, unknown> = {}) => {
  const doc = await DataLakeModel.create({
    name,
    slug: name,
    fileTagPrefix: `${name}:`,
    datalakeTag: `datalake:${name}`,
    createdByUserId,
    status: 'active',
    ...extra,
  });
  ids[name] = String(doc._id);
};

const db = {
  dataLakes: dataLakeRepository,
  dataLakeAccessGrants: dataLakeAccessGrantRepository,
  settings: adminSettingsRepository,
};
const panelIds = async (req: PanelRequest) => (await resolvePanelLakes(req, db)).map(r => r.id).sort();
const idsOf = (...names: string[]) => names.map(n => ids[n]).sort();

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
  const org = String((await Organization.create({ name: 'member-org', userId: A }))._id);
  await seedLake('own', A);
  await seedLake('org-member', C, { organizationId: org });
  await seedLake('private-other', B);
  await seedLake('entitled', C, { requiredEntitlement: KEY, isPublic: true });
  await seedLake('public-unfollowed', C, { isPublic: true });
  await seedLake('granted', C);
  await DataLakeAccessGrantModel.create({
    dataLakeId: ids.granted,
    principalType: 'user',
    principalId: A,
    role: 'curator',
    grantedByUserId: C,
  });
});

beforeEach(() => {
  followed.ids = undefined;
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

describe('resolvePanelLakes', () => {
  it('gives an admin the same lakes as a non-admin with the same reach, entitlement-granted included', async () => {
    const asMember = await panelIds(reqOf(A, { keys: [KEY] }));
    const asAdmin = await panelIds(reqOf(A, { isAdmin: true, keys: [KEY] }));

    expect(asAdmin).toEqual(asMember);
    expect(asAdmin).toEqual(idsOf('own', 'org-member', 'entitled', 'public-unfollowed', 'granted'));
    expect(asAdmin).not.toContain(ids['private-other']);
  });

  it('gives a developer-tagged user member reach, not every tenant lake', async () => {
    const got = await panelIds(reqOf(B, { tags: ['developer'] }));
    expect(got).toContain(ids['private-other']);
    expect(got).not.toContain(ids.own);
    expect(got).not.toContain(ids['org-member']);
  });

  it('drops an unfollowed public lake while follow is on, and lists it after the follow', async () => {
    followed.ids = [];
    expect(await panelIds(reqOf(A, { isAdmin: true, keys: [KEY] }))).not.toContain(ids['public-unfollowed']);

    followed.ids = [ids['public-unfollowed']];
    expect(await panelIds(reqOf(A, { isAdmin: true, keys: [KEY] }))).toContain(ids['public-unfollowed']);
  });

  it('keeps the pending-review count and finish-connect state on an admin caller rows', async () => {
    await seedLake('pending-gh', A, { status: 'draft', pendingConnector: 'github' });
    const rows = await resolvePanelLakes(reqOf(A, { isAdmin: true, keys: [KEY] }), {
      ...db,
      dataLakeProposals: { countPendingByLakes: async lakeIds => Object.fromEntries(lakeIds.map(id => [id, 3])) },
      gitHubLakeConnections: { findBoundDataLakeIds: async () => [] },
    });
    const row = rows.find(r => r.id === ids['pending-gh'])!;

    expect(row.pendingProposalCount).toBe(3);
    expect(row.hasGitHubConnection).toBe(false);
  });
});
