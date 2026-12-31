import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { attachOrgApiKeyReach, attachSpaceReach, type IUserDocument } from '@bike4mind/common';

// The ability builder pulls in the Mongoose models purely as CASL subject types;
// stub them so this stays a pure permission-rule unit test (no DB).
const models = vi.hoisted(() => ({
  Session: class Session {},
  User: class User {},
  FabFile: class FabFile {},
  Organization: class Organization {},
  AdminSettings: class AdminSettings {},
  ModalModel: class ModalModel {},
  CounterLog: class CounterLog {},
  FeedbackModel: class FeedbackModel {},
  Invite: class Invite {},
  Prompt: class Prompt {},
  Project: class Project {},
  UserActivityCounter: class UserActivityCounter {},
}));
vi.mock('../models/auth/SessionModel', () => ({ Session: models.Session }));
vi.mock('../models/auth/UserModel', () => ({ User: models.User }));
vi.mock('../models/auth/UserActivityCounterModel', () => ({ UserActivityCounter: models.UserActivityCounter }));
vi.mock('../models/content/FabFileModel', () => ({ FabFile: models.FabFile }));
vi.mock('../models/content/PromptModel', () => ({ Prompt: models.Prompt }));
vi.mock('../models/content/ProjectModel', () => ({ Project: models.Project }));
vi.mock('../models/infra/admin/OrganizationModel', () => ({ Organization: models.Organization }));
vi.mock('../models/infra/ops/AdminSettingsModel', () => ({ AdminSettings: models.AdminSettings }));
vi.mock('../models/infra/ops/CounterLogModel', () => ({ CounterLog: models.CounterLog }));
vi.mock('../models/social/ModalModel', () => ({ ModalModel: models.ModalModel }));
vi.mock('../models/social/FeedbackModel', () => ({ FeedbackModel: models.FeedbackModel }));
vi.mock('../models/social/InviteModel', () => ({ Invite: models.Invite }));

import { defineAbilitiesFor } from './ability';
import { accessibleBy } from '@casl/mongoose';

const { Prompt, FabFile, FeedbackModel, Project, ModalModel, User, AdminSettings, Organization, Session } = models;

const makeUser = (overrides: Partial<IUserDocument> = {}): IUserDocument =>
  ({ id: 'u1', isAdmin: false, tags: [], groups: [], email: 'user@example.com', ...overrides }) as IUserDocument;

// Mirrors the HTTP ability (packages/server-utils/src/auth/ability.ts) - both must gate
// Prompt writes on admin-or-developer and stay in sync (the two definitions
// diverging on the retired 'Analyst' tag is exactly what this guards against).
describe('db-core defineAbilitiesFor - Prompt library', () => {
  it('lets any authenticated user read Prompts', () => {
    expect(defineAbilitiesFor(makeUser()).can('read', Prompt)).toBe(true);
  });

  it('lets an admin create/update/delete Prompts', () => {
    const a = defineAbilitiesFor(makeUser({ isAdmin: true }));
    expect(a.can('create', Prompt)).toBe(true);
    expect(a.can('update', Prompt)).toBe(true);
    expect(a.can('delete', Prompt)).toBe(true);
  });

  it('lets a developer-tagged user create/update/delete Prompts (case-insensitive per hasDeveloperUserTag)', () => {
    expect(defineAbilitiesFor(makeUser({ tags: ['Developer'] })).can('create', Prompt)).toBe(true);
    expect(defineAbilitiesFor(makeUser({ tags: ['developer'] })).can('delete', Prompt)).toBe(true);
  });

  it('denies a plain user Prompt writes', () => {
    const a = defineAbilitiesFor(makeUser({ tags: ['Customer'] }));
    expect(a.can('create', Prompt)).toBe(false);
    expect(a.can('update', Prompt)).toBe(false);
    expect(a.can('delete', Prompt)).toBe(false);
  });

  it('no longer grants Prompt writes on the retired "Analyst" tag alone', () => {
    const a = defineAbilitiesFor(makeUser({ tags: ['Analyst'] }));
    expect(a.can('create', Prompt)).toBe(false);
    expect(a.can('update', Prompt)).toBe(false);
    expect(a.can('delete', Prompt)).toBe(false);
  });

  it('grants nothing to an undefined user', () => {
    expect(defineAbilitiesFor(undefined).can('read', Prompt)).toBe(false);
  });
});

// Org Groups (#1172): the db-core ability is the copy the quest/slack processors and the
// image/video generators compile into a Mongo query via accessibleBy - the path where a
// cross-element group match actually bites. Must stay in sync with the HTTP ability
// (packages/server-utils/src/auth/ability.ts); these mirror that file's group tests exactly.
describe('db-core defineAbilitiesFor - Modal management', () => {
  const canManageModals = (a: ReturnType<typeof defineAbilitiesFor>) =>
    a.can('create', ModalModel) && a.can('update', ModalModel) && a.can('delete', ModalModel);

  it('lets a full admin and a settings:manage delegate create/update/delete modals', () => {
    expect(canManageModals(defineAbilitiesFor(makeUser({ isAdmin: true })))).toBe(true);
    expect(canManageModals(defineAbilitiesFor(makeUser({ adminPermissions: ['settings:manage'] })))).toBe(true);
  });

  it.each([
    ['no permissions', { adminPermissions: undefined }],
    ['an empty grant list', { adminPermissions: [] }],
    ['a different permission', { adminPermissions: ['support:read'] }],
  ])('denies modal writes to a user with %s', (_label, overrides) => {
    const a = defineAbilitiesFor(makeUser(overrides as Partial<IUserDocument>));
    expect(a.can('create', ModalModel)).toBe(false);
    expect(a.can('update', ModalModel)).toBe(false);
    expect(a.can('delete', ModalModel)).toBe(false);
    expect(a.can('read', ModalModel)).toBe(true);
  });

  it('does not extend a settings:manage delegate to User or AdminSettings writes', () => {
    const a = defineAbilitiesFor(makeUser({ adminPermissions: ['settings:manage'] }));
    expect(a.can('delete', User)).toBe(false);
    expect(a.can('update', AdminSettings)).toBe(false);
  });
});

describe('db-core defineAbilitiesFor - group-shared document access', () => {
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

  // The over-broad-grant guard: groupId and permission must hold on the SAME entry.
  // The user is in g1 (granted only `share`); `read` is granted to g2, which they are
  // NOT in. A dotted filter satisfied the two conditions across the two entries and
  // leaked read; $elemMatch keeps them denied.
  it('does not leak a permission granted to a different group (no cross-element match)', () => {
    const ability = defineAbilitiesFor(makeUser({ groups: ['g1'] }));
    const doc = sharedWithGroups([
      { groupId: 'g1', permissions: ['share'] },
      { groupId: 'g2', permissions: ['read'] },
    ]);
    expect(ability.can('read', doc)).toBe(false);
    expect(ability.can('share', doc)).toBe(true);
  });

  it('denies when the user has no groups (empty array is the prod no-op)', () => {
    const ability = defineAbilitiesFor(makeUser({ groups: [] }));
    const doc = sharedWithGroups([{ groupId: 'g1', permissions: ['read'] }]);
    expect(ability.can('read', doc)).toBe(false);
  });
});

describe('db-core defineAbilitiesFor - Organization read is membership-only', () => {
  type AclRow = { userId?: string; groupId?: string; permissions: string[] };
  const org = (fields: { userId?: string; users?: AclRow[]; groups?: AclRow[]; isGlobalRead?: boolean }) =>
    Object.assign(new Organization(), { userId: 'owner', users: [], groups: [], ...fields });

  it('grants read to the owner and to a users[] row that confers membership', () => {
    const ability = defineAbilitiesFor(makeUser());
    expect(ability.can('read', org({ userId: 'u1' }))).toBe(true);
    expect(ability.can('read', org({ users: [{ userId: 'u1', permissions: ['read'] }] }))).toBe(true);
    expect(ability.can('read', org({ users: [{ userId: 'u1', permissions: ['write'] }] }))).toBe(true);
  });

  it('refuses a users[] row that grants nothing conferring membership', () => {
    const ability = defineAbilitiesFor(makeUser());
    expect(ability.can('read', org({ users: [{ userId: 'u1', permissions: ['share'] }] }))).toBe(false);
  });

  it('does not grant read on isGlobalRead alone', () => {
    expect(defineAbilitiesFor(makeUser()).can('read', org({ isGlobalRead: true }))).toBe(false);
  });

  it('does not grant read on a group share alone, including an org-owned key grant', () => {
    const groupShare = org({ groups: [{ groupId: 'g1', permissions: ['read'] }] });
    expect(defineAbilitiesFor(makeUser({ groups: ['g1'] })).can('read', groupShare)).toBe(false);
    const keyAccount = attachOrgApiKeyReach(makeUser({ id: 'svc', groups: [] }), {
      organizationId: 'org-1',
      readGroupIds: ['g1'],
      dataLakeOrgIds: [],
    });
    expect(defineAbilitiesFor(keyAccount).can('read', groupShare)).toBe(false);
  });

  it('still lets a platform admin read any org', () => {
    expect(defineAbilitiesFor(makeUser({ isAdmin: true })).can('read', org({}))).toBe(true);
  });

  it('compiles a list query with no isGlobalRead or groups arm', () => {
    const query = JSON.stringify(
      accessibleBy(defineAbilitiesFor(makeUser({ groups: ['g1'] })), 'read').ofType(Organization)
    );
    expect(query).not.toContain('isGlobalRead');
    expect(query).not.toContain('groups');
    expect(query).toContain('"userId":"u1"');
  });

  it('keeps read on the other shareables unchanged (isGlobalRead and group shares still read)', () => {
    const ability = defineAbilitiesFor(makeUser({ groups: ['g1'] }));
    expect(ability.can('read', Object.assign(new Project(), { userId: 'x', isGlobalRead: true }))).toBe(true);
    expect(
      ability.can(
        'read',
        Object.assign(new FabFile(), { userId: 'x', groups: [{ groupId: 'g1', permissions: ['read'] }] })
      )
    ).toBe(true);
  });
});

// An org-owned API key's service account owns nothing and is in no group; its per-key grants
// (b4m-core/common utils/orgApiKeyReach.ts) widen only the READ arm, never update/delete/share.
describe('db-core defineAbilitiesFor - org-owned API key reach', () => {
  type GroupShare = { groupId: string; permissions: string[] };
  const keyUser = (readGroupIds: string[]) =>
    attachOrgApiKeyReach(makeUser({ id: 'svc', groups: [] }), {
      organizationId: 'org-1',
      readGroupIds,
      dataLakeOrgIds: [],
    });
  const fullAccess = ['read', 'update', 'delete', 'share'];
  const projectSharedWith = (groups: GroupShare[]) =>
    Object.assign(new Project(), { userId: 'member', users: [], groups });
  const fileSharedWith = (groups: GroupShare[]) =>
    Object.assign(new FabFile(), { userId: 'member', users: [], groups });

  it('reads a project and a file shared with a granted group', () => {
    const ability = defineAbilitiesFor(keyUser(['g1']));
    expect(ability.can('read', projectSharedWith([{ groupId: 'g1', permissions: fullAccess }]))).toBe(true);
    expect(ability.can('read', fileSharedWith([{ groupId: 'g1', permissions: fullAccess }]))).toBe(true);
  });

  it('never updates, deletes or shares through a granted group, even when the share allows it', () => {
    const ability = defineAbilitiesFor(keyUser(['g1']));
    const project = projectSharedWith([{ groupId: 'g1', permissions: fullAccess }]);
    expect(ability.can('update', project)).toBe(false);
    expect(ability.can('delete', project)).toBe(false);
    expect(ability.can('share', project)).toBe(false);
  });

  it("cannot read a member's private project or one shared only with an ungranted group", () => {
    const ability = defineAbilitiesFor(keyUser(['g1']));
    expect(ability.can('read', projectSharedWith([]))).toBe(false);
    expect(ability.can('read', projectSharedWith([{ groupId: 'g2', permissions: ['read'] }]))).toBe(false);
  });

  it('loses read once the project is unshared from the granted group', () => {
    const ability = defineAbilitiesFor(keyUser(['g1']));
    const project = projectSharedWith([{ groupId: 'g1', permissions: ['read'] }]);
    expect(ability.can('read', project)).toBe(true);
    project.groups = [];
    expect(ability.can('read', project)).toBe(false);
  });

  it('denies by default with an empty reach', () => {
    const ability = defineAbilitiesFor(keyUser([]));
    expect(ability.can('read', projectSharedWith([{ groupId: 'g1', permissions: ['read'] }]))).toBe(false);
  });

  it('compiles the granted groups into the read query only', () => {
    const ability = defineAbilitiesFor(keyUser(['g1']));
    expect(JSON.stringify(accessibleBy(ability, 'read').ofType(Project))).toContain('"g1"');
    expect(JSON.stringify(accessibleBy(ability, 'update').ofType(Project))).not.toContain('"g1"');
  });
});

// Mirrors the HTTP ability's Feedback block (packages/server-utils/src/auth/ability.ts). Both grant a
// reporter { userId }-scoped read and delete; if one side drops the condition, that side hands
// every logged-in user the admin view, so both are pinned separately.
describe('db-core defineAbilitiesFor - Feedback read/delete scoping', () => {
  const ownReport = Object.assign(new FeedbackModel(), { userId: 'u1' });
  const othersReport = Object.assign(new FeedbackModel(), { userId: 'someone-else' });

  it("lets a reporter read and retract their own report, but not anyone else's", () => {
    const a = defineAbilitiesFor(makeUser());
    expect(a.can('read', ownReport)).toBe(true);
    expect(a.can('delete', ownReport)).toBe(true);
    expect(a.can('read', othersReport)).toBe(false);
    expect(a.can('delete', othersReport)).toBe(false);
  });

  it('lets an admin read and delete any report', () => {
    const a = defineAbilitiesFor(makeUser({ isAdmin: true }));
    expect(a.can('read', othersReport)).toBe(true);
    expect(a.can('delete', othersReport)).toBe(true);
  });

  it('pins the footgun: a by-class check passes for a non-owner, an instance check does not', () => {
    const a = defineAbilitiesFor(makeUser());
    expect(a.can('read', FeedbackModel)).toBe(true);
    expect(a.can('read', othersReport)).toBe(false);
  });

  it('narrows a list query to the caller, opens it for an admin, and fails closed with no grant', () => {
    expect(JSON.stringify(accessibleBy(defineAbilitiesFor(makeUser()), 'read').ofType(FeedbackModel))).toContain('u1');
    expect(accessibleBy(defineAbilitiesFor(makeUser({ isAdmin: true })), 'read').ofType(FeedbackModel)).toEqual({});
    expect(accessibleBy(defineAbilitiesFor(undefined), 'read').ofType(FeedbackModel)).toEqual({
      $expr: { $eq: [0, 1] },
    });
  });
});

// The user arm of the same gate as the group block above. This copy is the one the
// quest/slack processors and websocket subscriptions compile into a Mongo query via
// accessibleBy, which is where the cross-entry user match actually bit. Must stay in
// sync with the HTTP ability (apps/client/server/auth/__tests__/ability.test.ts).
describe('db-core defineAbilitiesFor - user-shared document access', () => {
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

  // Project was absent from this copy's resource arm while the HTTP copy carried it, so every
  // caller reaching CASL through @bike4mind/database (the quest, slack-quest, image-edit,
  // image-generation and video-generation queue handlers) saw a shared project as unreachable.
  it('grants a shared Project, which the db-core copy used to omit entirely', () => {
    const ability = defineAbilitiesFor(makeUser());
    const project = Object.assign(new Project(), {
      userId: 'owner',
      users: [{ userId: 'u1', permissions: ['read', 'update'] }],
      groups: [],
    });
    expect(ability.can('read', project)).toBe(true);
    expect(ability.can('update', project)).toBe(true);
  });

  it('still denies a Project shared with somebody else', () => {
    const ability = defineAbilitiesFor(makeUser());
    const project = Object.assign(new Project(), {
      userId: 'owner',
      users: [{ userId: 'someone-else', permissions: ['read'] }],
      groups: [],
    });
    expect(ability.can('read', project)).toBe(false);
  });
});

// Mirrors the HTTP ability's FabFile export block (packages/server-utils/src/auth/ability.ts). The
// knowledge-files export route compiles this into a Mongo query via accessibleBy, so a missing
// rule here empties the archive exactly as a missing rule there does.
describe('db-core defineAbilitiesFor - FabFile export scoping', () => {
  const ownDoc = () => Object.assign(new FabFile(), { userId: 'u1' });
  const othersDoc = () => Object.assign(new FabFile(), { userId: 'someone-else' });

  it("lets a user export their own files but not someone else's", () => {
    const a = defineAbilitiesFor(makeUser());
    expect(a.can('export', ownDoc())).toBe(true);
    expect(a.can('export', othersDoc())).toBe(false);
  });

  it("scopes the export query to the caller and to an admin's own files, and fails closed without one", () => {
    expect(accessibleBy(defineAbilitiesFor(makeUser()), 'export').ofType(FabFile)).toEqual({
      $or: [{ userId: 'u1' }],
    });
    expect(accessibleBy(defineAbilitiesFor(makeUser({ isAdmin: true })), 'export').ofType(FabFile)).toEqual({
      $or: [{ userId: 'u1' }],
    });
    expect(accessibleBy(defineAbilitiesFor(undefined), 'export').ofType(FabFile)).toEqual({
      $expr: { $eq: [0, 1] },
    });
  });
});

// The user/group share arm used to be hand-copied into packages/server-utils/src/auth/ability.ts, and the
// copies drifted twice: a dotted cross-entry over-grant, and a missing Project resource. The BODY
// is now one exported function both builders call, so it cannot drift and the behavioural tests
// above cover the HTTP ability too. The resource LIST still lives with each caller - each builder
// registers rules against the models it imported and CASL matches subjects by constructor - so the
// list is the one thing left that can diverge, and it is what this compares.
describe('shared shareable arm', () => {
  const dbCoreSource = fs.readFileSync(path.resolve(__dirname, './ability.ts'), 'utf-8');
  const clientSource = fs.readFileSync(
    path.resolve(__dirname, '../../../../packages/server-utils/src/auth/ability.ts'),
    'utf-8'
  );

  const resourcesPassedTo = (source: string): string[] => {
    const match = source.match(/applySharedShareableRules\(allow, user, \[([^\]]+)\]\)/);
    if (!match) throw new Error('No applySharedShareableRules(allow, user, [...]) call found');
    return match[1]
      .split(',')
      .map(r => r.trim())
      .filter(Boolean);
  };

  it('is called by both ability builders rather than rebuilt in either', () => {
    expect(dbCoreSource).toContain('applySharedShareableRules(allow, user, [');
    expect(clientSource).toContain('applySharedShareableRules(allow, user, [');
    // Neither may grow a resource loop of its own again.
    expect(clientSource).not.toMatch(/\]\.forEach\(resource\s*=>/);
  });

  it('is given the same resource set by both', () => {
    expect(new Set(resourcesPassedTo(dbCoreSource))).toEqual(new Set(resourcesPassedTo(clientSource)));
  });

  it('covers Project, whose absence from db-core made shared projects unreachable in queue handlers', () => {
    expect(resourcesPassedTo(dbCoreSource)).toContain('Project');
  });

  it('routes Organization through the membership-only arm in both builders, never the shared one', () => {
    for (const source of [dbCoreSource, clientSource]) {
      expect(source).toContain('applyOrganizationShareableRules(allow, user, Organization);');
      expect(resourcesPassedTo(source)).not.toContain('Organization');
    }
  });

  it('does not reintroduce the dotted cross-entry filter in either copy', () => {
    // Comment lines stripped first: both files legitimately *describe* the dotted form as the bug
    // they exist to avoid, and matching that prose would make this test unfailable-by-design.
    const codeOnly = (source: string) =>
      source
        .split('\n')
        .filter(line => {
          const trimmed = line.trim();
          return !trimmed.startsWith('//') && !trimmed.startsWith('*') && !trimmed.startsWith('/*');
        })
        .join('\n');

    // Quote-agnostic: a double-quoted or backticked `users.userId` is the same over-grant, and
    // prettier's quote rule is not a security control.
    const dottedPaths = ['users.userId', 'users.permissions', 'groups.groupId'];
    for (const source of [clientSource, dbCoreSource]) {
      const code = codeOnly(source);
      for (const path of dottedPaths) {
        expect(code).not.toMatch(new RegExp(`['"\`]${path.replace(/\./g, '\\.')}['"\`]`));
      }
    }
  });
});

// Space reach (b4m-core/common utils/spaceReach.ts) is attached only by reader routes; it widens
// Session read and nothing else.
describe('db-core defineAbilitiesFor - Space share read', () => {
  const memberWith = (organizationIds: string[] = []) =>
    attachSpaceReach(makeUser({ id: 'member', groups: [] }), { spaceIds: ['space-1'], organizationIds });
  const notebook = (fields: Record<string, unknown>) =>
    Object.assign(new Session(), { userId: 'owner', users: [], groups: [], ...fields });
  const spaces = [{ spaceId: 'space-1', permissions: ['read'] }];

  it('reads a notebook shared with one of its Spaces, and no more', () => {
    const ability = defineAbilitiesFor(memberWith());
    const shared = notebook({ spaces, organizationId: null });
    expect(ability.can('read', shared)).toBe(true);
    expect(ability.can('update', shared)).toBe(false);
    expect(ability.can('share', shared)).toBe(false);
    expect(ability.can('clone', shared)).toBe(false);
    expect(ability.can('export', shared)).toBe(false);
  });

  it('reaches an org notebook only from inside that org', () => {
    const shared = notebook({ spaces, organizationId: 'org-1' });
    expect(defineAbilitiesFor(memberWith(['org-2'])).can('read', shared)).toBe(false);
    expect(defineAbilitiesFor(memberWith(['org-1'])).can('read', shared)).toBe(true);
  });

  it('adds nothing without reach, and the query arm is in the accessibleBy filter only with it', () => {
    const shared = notebook({ spaces, organizationId: null });
    expect(defineAbilitiesFor(makeUser({ id: 'member', groups: [] })).can('read', shared)).toBe(false);
    const withReach = JSON.stringify(accessibleBy(defineAbilitiesFor(memberWith())).ofType(Session as never));
    const without = JSON.stringify(
      accessibleBy(defineAbilitiesFor(makeUser({ id: 'member' }))).ofType(Session as never)
    );
    expect(withReach).toContain('space-1');
    expect(without).not.toContain('spaces');
  });
});
