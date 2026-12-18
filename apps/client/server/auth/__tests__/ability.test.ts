import { describe, it, expect, vi } from 'vitest';
import type { IUserDocument } from '@bike4mind/common';

// Stub model classes: the ability registers rules against whatever classes its per-model imports
// return, and CASL matches these. The shared share arm (@bike4mind/database/ability) stays real - it
// takes the resource list as a parameter.
const models = vi.hoisted(() => ({
  AdminSettings: class AdminSettings {},
  CounterLog: class CounterLog {},
  Session: class Session {
    static find() {
      return { select: () => [] };
    }
  },
  User: class User {},
  Invite: class Invite {},
  Prompt: class Prompt {},
  UserActivityCounter: class UserActivityCounter {},
  FeedbackModel: class FeedbackModel {},
  ModalModel: class ModalModel {},
  Organization: class Organization {},
  FabFile: class FabFile {},
  Memento: class Memento {},
  Project: class Project {},
}));
vi.mock('@bike4mind/database/models/auth/SessionModel', () => ({ Session: models.Session }));
vi.mock('@bike4mind/database/models/auth/UserActivityCounterModel', () => ({
  UserActivityCounter: models.UserActivityCounter,
}));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({ User: models.User }));
vi.mock('@bike4mind/database/models/content/FabFileModel', () => ({ FabFile: models.FabFile }));
vi.mock('@bike4mind/database/models/content/MementoModel', () => ({ Memento: models.Memento }));
vi.mock('@bike4mind/database/models/content/ProjectModel', () => ({ Project: models.Project }));
vi.mock('@bike4mind/database/models/content/PromptModel', () => ({ Prompt: models.Prompt }));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({ Organization: models.Organization }));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ AdminSettings: models.AdminSettings }));
vi.mock('@bike4mind/database/models/infra/ops/CounterLogModel', () => ({ CounterLog: models.CounterLog }));
vi.mock('@bike4mind/database/models/social/FeedbackModel', () => ({ FeedbackModel: models.FeedbackModel }));
vi.mock('@bike4mind/database/models/social/InviteModel', () => ({ Invite: models.Invite }));
vi.mock('@bike4mind/database/models/social/ModalModel', () => ({ ModalModel: models.ModalModel }));

vi.mock('@bike4mind/server-utils/models/Subscription', () => ({
  Subscription: class Subscription {},
}));

import defineAbilitiesFor from '@bike4mind/server-utils/auth/ability';
import { accessibleBy } from '@casl/mongoose';

const { Prompt, FabFile, FeedbackModel, Organization, ModalModel, User, AdminSettings } = models;

const makeUser = (overrides: Partial<IUserDocument> = {}): IUserDocument =>
  ({
    id: 'u1',
    isAdmin: false,
    tags: [],
    groups: [],
    email: 'user@example.com',
    ...overrides,
  }) as IUserDocument;

describe('defineAbilitiesFor - Prompt library permissions', () => {
  it('everyone (any authenticated user) can read Prompts', () => {
    const ability = defineAbilitiesFor(makeUser());
    expect(ability.can('read', Prompt)).toBe(true);
  });

  it('an admin can create/update/delete Prompts', () => {
    const ability = defineAbilitiesFor(makeUser({ isAdmin: true }));
    expect(ability.can('create', Prompt)).toBe(true);
    expect(ability.can('update', Prompt)).toBe(true);
    expect(ability.can('delete', Prompt)).toBe(true);
  });

  it('a developer-tagged user can create/update/delete Prompts', () => {
    const ability = defineAbilitiesFor(makeUser({ tags: ['Developer'] }));
    expect(ability.can('create', Prompt)).toBe(true);
    expect(ability.can('update', Prompt)).toBe(true);
    expect(ability.can('delete', Prompt)).toBe(true);
  });

  it('matches the developer tag case-insensitively, mirroring hasDeveloperUserTag', () => {
    const ability = defineAbilitiesFor(makeUser({ tags: ['developer'] }));
    expect(ability.can('delete', Prompt)).toBe(true);
  });

  it('a plain user (neither admin nor developer) cannot create/update/delete Prompts', () => {
    const ability = defineAbilitiesFor(makeUser({ tags: ['Customer'] }));
    expect(ability.can('create', Prompt)).toBe(false);
    expect(ability.can('update', Prompt)).toBe(false);
    expect(ability.can('delete', Prompt)).toBe(false);
  });

  it('the literal "Analyst" tag alone (no admin, no developer) no longer grants Prompt write access', () => {
    // The gate used to be Analyst-tag-only, with no admin fallback - replaced
    // with admin-or-developer (2026-07-08). A lone Analyst tag is not developer.
    const ability = defineAbilitiesFor(makeUser({ tags: ['Analyst'] }));
    expect(ability.can('create', Prompt)).toBe(false);
    expect(ability.can('update', Prompt)).toBe(false);
    expect(ability.can('delete', Prompt)).toBe(false);
  });

  it('undefined user gets no abilities at all', () => {
    const ability = defineAbilitiesFor(undefined);
    expect(ability.can('read', Prompt)).toBe(false);
    expect(ability.can('create', Prompt)).toBe(false);
  });
});

// Org Groups Phase 2b (#1174): exercise the dormant `user.groups` consumer in the
// CASL access gate with a NON-empty groups array. `groups[]` on a shareable doc pairs a
// groupId with the permissions that group is granted; access requires the user to be a
// member of a group whose entry carries the requested permission.
describe('defineAbilitiesFor - group-shared document access', () => {
  type GroupShare = { groupId: string; permissions: string[] };
  const sharedWithGroups = (groups: GroupShare[]) =>
    Object.assign(new FabFile(), { userId: 'owner', users: [], groups });

  it('grants read to a member of a group the doc shares read with', () => {
    const ability = defineAbilitiesFor(makeUser({ groups: ['g1'] }));
    const doc = sharedWithGroups([{ groupId: 'g1', permissions: ['read'] }]);
    expect(ability.can('read', doc)).toBe(true);
  });

  it('denies a non-member (no overlapping group id)', () => {
    const ability = defineAbilitiesFor(makeUser({ groups: ['g-other'] }));
    const doc = sharedWithGroups([{ groupId: 'g1', permissions: ['read'] }]);
    expect(ability.can('read', doc)).toBe(false);
  });

  it('denies when the matched group lacks the requested permission', () => {
    const ability = defineAbilitiesFor(makeUser({ groups: ['g1'] }));
    const doc = sharedWithGroups([{ groupId: 'g1', permissions: ['share'] }]);
    expect(ability.can('read', doc)).toBe(false);
    expect(ability.can('share', doc)).toBe(true);
  });

  it('denies when the user has no groups (empty array is the prod no-op)', () => {
    const ability = defineAbilitiesFor(makeUser({ groups: [] }));
    const doc = sharedWithGroups([{ groupId: 'g1', permissions: ['read'] }]);
    expect(ability.can('read', doc)).toBe(false);
  });

  // The over-broad-grant guard: groupId and permission must hold on the SAME entry.
  // The user is in g1 (granted only `share`); `read` is granted to g2, which they are
  // NOT in. A dotted filter would satisfy the two conditions across the two entries and
  // leak read; $elemMatch keeps them denied.
  it('does not leak a permission granted to a different group (no cross-element match)', () => {
    const ability = defineAbilitiesFor(makeUser({ groups: ['g1'] }));
    const doc = sharedWithGroups([
      { groupId: 'g1', permissions: ['share'] },
      { groupId: 'g2', permissions: ['read'] },
    ]);
    expect(ability.can('read', doc)).toBe(false);
  });

  it('resolves the right entry when a doc is shared with several groups', () => {
    const ability = defineAbilitiesFor(makeUser({ groups: ['g2'] }));
    const doc = sharedWithGroups([
      { groupId: 'g1', permissions: ['read'] },
      { groupId: 'g2', permissions: ['read', 'update'] },
    ]);
    expect(ability.can('update', doc)).toBe(true);
  });
});

describe('defineAbilitiesFor - Feedback read/delete scoping', () => {
  // A reporter owns fb-own; someone else owns fb-other. Instances, not the class: every non-admin
  // feedback grant carries a { userId } condition, and a by-class check does not evaluate it.
  const ownReport = Object.assign(new FeedbackModel(), { userId: 'u1' });
  const othersReport = Object.assign(new FeedbackModel(), { userId: 'someone-else' });

  it('lets a reporter read and retract their OWN report', () => {
    const ability = defineAbilitiesFor(makeUser());
    expect(ability.can('read', ownReport)).toBe(true);
    expect(ability.can('delete', ownReport)).toBe(true);
  });

  it("denies a reporter reading or deleting SOMEONE ELSE'S report", () => {
    const ability = defineAbilitiesFor(makeUser());
    expect(ability.can('read', othersReport)).toBe(false);
    expect(ability.can('delete', othersReport)).toBe(false);
  });

  it('lets an admin read and delete any report', () => {
    const ability = defineAbilitiesFor(makeUser({ isAdmin: true }));
    expect(ability.can('read', othersReport)).toBe(true);
    expect(ability.can('delete', othersReport)).toBe(true);
  });

  it('pins the footgun these grants create: the by-class check passes for a non-owner', () => {
    // This is why every feedback route authorizes against the fetched instance (read/update/
    // delete) or narrows the query with accessibleBy (list). If a route ever reverts to a
    // by-class check, it hands every logged-in user the admin view - and this assertion is the
    // record of why that check is not safe here.
    const ability = defineAbilitiesFor(makeUser());
    expect(ability.can('read', FeedbackModel)).toBe(true);
    expect(ability.can('delete', FeedbackModel)).toBe(true);
    expect(ability.can('read', othersReport)).toBe(false);
    expect(ability.can('delete', othersReport)).toBe(false);
  });

  it('narrows a list query to the caller for a non-admin, and not at all for an admin', () => {
    // accessibleBy is what pages/api/feedback/index.ts uses to scope the list; these are the two
    // shapes it must produce.
    const reporterScope = accessibleBy(defineAbilitiesFor(makeUser()), 'read').ofType(FeedbackModel);
    expect(JSON.stringify(reporterScope)).toContain('u1');

    const adminScope = accessibleBy(defineAbilitiesFor(makeUser({ isAdmin: true })), 'read').ofType(FeedbackModel);
    expect(adminScope).toEqual({});
  });

  it('fails closed for a caller with no read grant at all', () => {
    // An unsatisfiable filter, never an empty one: an empty filter would match the whole
    // collection.
    const scope = accessibleBy(defineAbilitiesFor(undefined), 'read').ofType(FeedbackModel);
    expect(scope).toEqual({ $expr: { $eq: [0, 1] } });
    expect(scope).not.toEqual({});
  });
});

// The user arm of the same gate as the group block above: `users[]` pairs a userId with
// the permissions that user is granted, and both must hold on the SAME entry. Must stay
// in sync with the db-core copy (packages/database/src/utils/ability.test.ts).
describe('defineAbilitiesFor - user-shared document access', () => {
  type UserShare = { userId: string; permissions: string[] };
  const sharedWithUsers = (users: UserShare[]) => Object.assign(new FabFile(), { userId: 'owner', users, groups: [] });

  it('grants read to a user the doc shares read with', () => {
    const ability = defineAbilitiesFor(makeUser());
    const doc = sharedWithUsers([{ userId: 'u1', permissions: ['read'] }]);
    expect(ability.can('read', doc)).toBe(true);
  });

  it('denies a user the doc is not shared with', () => {
    const ability = defineAbilitiesFor(makeUser());
    const doc = sharedWithUsers([{ userId: 'someone-else', permissions: ['read'] }]);
    expect(ability.can('read', doc)).toBe(false);
  });

  it('denies when the matched entry lacks the requested permission', () => {
    const ability = defineAbilitiesFor(makeUser());
    const doc = sharedWithUsers([{ userId: 'u1', permissions: ['share'] }]);
    expect(ability.can('read', doc)).toBe(false);
    expect(ability.can('share', doc)).toBe(true);
  });

  // The over-broad-grant guard, and unlike the group arm this one is live rather than
  // dormant: there is no empty-collection gate in front of it, so the dotted filter
  // reached production through accessibleBy. The caller holds only `share` on their own
  // entry and `read` belongs to a co-collaborator's; dotted satisfied the two halves
  // across the two entries and leaked read. The `share` assertion is the positive
  // control that the entry still matches at all.
  it('does not leak a permission granted to a different user (no cross-element match)', () => {
    const ability = defineAbilitiesFor(makeUser());
    const doc = sharedWithUsers([
      { userId: 'u1', permissions: ['share'] },
      { userId: 'collaborator', permissions: ['read'] },
    ]);
    expect(ability.can('read', doc)).toBe(false);
    expect(ability.can('share', doc)).toBe(true);
  });

  it('resolves the right entry when a doc is shared with several users', () => {
    const ability = defineAbilitiesFor(makeUser());
    const doc = sharedWithUsers([
      { userId: 'collaborator', permissions: ['read'] },
      { userId: 'u1', permissions: ['read', 'update'] },
    ]);
    expect(ability.can('update', doc)).toBe(true);
  });
});

// Knowledge Files "Export All" (pages/api/files/download.ts) picks its files with
// accessibleBy(ability, 'export').ofType(FabFile). With no export rule at all CASL answers
// with its unsatisfiable filter, so the route always zipped an empty archive.
describe('defineAbilitiesFor - FabFile export scoping', () => {
  const ownDoc = () => Object.assign(new FabFile(), { userId: 'u1' });
  const othersDoc = () => Object.assign(new FabFile(), { userId: 'someone-else' });

  it("lets a user export their own files but not someone else's", () => {
    const ability = defineAbilitiesFor(makeUser());
    expect(ability.can('export', ownDoc())).toBe(true);
    expect(ability.can('export', othersDoc())).toBe(false);
  });

  it('scopes the export query to the caller', () => {
    const scope = accessibleBy(defineAbilitiesFor(makeUser()), 'export').ofType(FabFile);
    expect(scope).toEqual({ $or: [{ userId: 'u1' }] });
  });

  // No `manage all` fallback is reintroduced: an admin exports the same own-only set, mirroring
  // the Session export rule. An org-wide dump belongs in a separate, audited admin tool.
  it("scopes an admin's export to the admin's own files too", () => {
    const scope = accessibleBy(defineAbilitiesFor(makeUser({ isAdmin: true })), 'export').ofType(FabFile);
    expect(scope).toEqual({ $or: [{ userId: 'u1' }] });
  });

  it('fails closed for a caller with no ability at all', () => {
    const scope = accessibleBy(defineAbilitiesFor(undefined), 'export').ofType(FabFile);
    expect(scope).toEqual({ $expr: { $eq: [0, 1] } });
    expect(scope).not.toEqual({});
  });
});

describe('defineAbilitiesFor - org manager rule', () => {
  const org = (fields: { adminUserIds: string[]; users: Array<{ userId: string; permissions: string[] }> }) =>
    Object.assign(new Organization(), { userId: 'owner', groups: [], ...fields });

  it('lets a manager with a roster row read and update the org', () => {
    const ability = defineAbilitiesFor(makeUser());
    const doc = org({ adminUserIds: ['u1'], users: [{ userId: 'u1', permissions: ['read'] }] });
    expect(ability.can('read', doc)).toBe(true);
    expect(ability.can('update', doc)).toBe(true);
    expect(ability.can('addUser', doc)).toBe(true);
  });

  it('denies a bare adminUserIds entry with no roster row', () => {
    const ability = defineAbilitiesFor(makeUser());
    const doc = org({ adminUserIds: ['u1'], users: [] });
    expect(ability.can('update', doc)).toBe(false);
    expect(ability.can('addUser', doc)).toBe(false);
  });

  it('requires both the roster row and the adminUserIds entry in the accessibleBy query', () => {
    const ability = defineAbilitiesFor(makeUser());
    const query = JSON.stringify(accessibleBy(ability, 'update').ofType(Organization));
    expect(query).toContain('"adminUserIds":"u1"');
    expect(query).toContain('"users":{"$elemMatch":{"userId":"u1"}}');
  });
});

describe('defineAbilitiesFor - modal management follows settings:manage', () => {
  const MODAL_ACTIONS = ['create', 'update', 'delete', 'manage'] as const;
  const delegate = () => defineAbilitiesFor(makeUser({ isAdmin: false, adminPermissions: ['settings:manage'] }));

  it('lets a settings:manage delegate manage modals and the modal tool subject', () => {
    const ability = delegate();
    for (const action of MODAL_ACTIONS) expect(ability.can(action, ModalModel)).toBe(true);
    expect(ability.can('manage', 'Modal')).toBe(true);
  });

  it('lets a full admin manage modals', () => {
    const ability = defineAbilitiesFor(makeUser({ isAdmin: true }));
    for (const action of MODAL_ACTIONS) expect(ability.can(action, ModalModel)).toBe(true);
    expect(ability.can('manage', 'Modal')).toBe(true);
  });

  it.each([
    ['no permissions', { adminPermissions: undefined }],
    ['an empty grant list', { adminPermissions: [] }],
    ['a different permission', { adminPermissions: ['support:read'] }],
  ])('denies modal writes with %s', (_label, overrides) => {
    const ability = defineAbilitiesFor(makeUser({ isAdmin: false, ...overrides }));
    for (const action of MODAL_ACTIONS) expect(ability.can(action, ModalModel)).toBe(false);
    expect(ability.can('manage', 'Modal')).toBe(false);
    expect(ability.can('read', ModalModel)).toBe(true);
  });

  it('does not hand a delegate the User, Organization or AdminSettings abilities', () => {
    const ability = delegate();
    expect(ability.can('update', User)).toBe(false);
    expect(ability.can('delete', User)).toBe(false);
    // Organization has conditional share rules for everyone, so compare against a plain user.
    const plain = defineAbilitiesFor(makeUser({ isAdmin: false }));
    for (const action of ['read', 'update', 'delete'] as const) {
      expect(ability.can(action, Organization)).toBe(plain.can(action, Organization));
    }
    expect(ability.can('update', AdminSettings)).toBe(false);
    expect(ability.can('create', AdminSettings)).toBe(false);
  });
});
