import { ExtractSubjectType, MongoAbility } from '@casl/ability';
import { AbilityBuilder, createMongoAbility, MongoQuery } from '@casl/ability';
import { Session } from '../models/auth/SessionModel';
import { User } from '../models/auth/UserModel';
import { UserActivityCounter } from '../models/auth/UserActivityCounterModel';
import { FabFile } from '../models/content/FabFileModel';
import { Prompt } from '../models/content/PromptModel';
import { Project } from '../models/content/ProjectModel';
import { Organization } from '../models/infra/admin/OrganizationModel';
import { AdminSettings } from '../models/infra/ops/AdminSettingsModel';
import { CounterLog } from '../models/infra/ops/CounterLogModel';
import { ModalModel } from '../models/social/ModalModel';
import { FeedbackModel } from '../models/social/FeedbackModel';
import { Invite } from '../models/social/InviteModel';
import {
  InvitePermission,
  IUserDocument,
  Permission,
  hasAdminPermission,
  hasDeveloperUserTag,
  readableGroupIds,
  spaceShareReadCondition,
  ORG_MEMBERSHIP_ACL_PERMISSIONS,
} from '@bike4mind/common';

export type Ability = MongoAbility;

/** The `can` of an `AbilityBuilder(createMongoAbility)`, which is what both callers hold. */
type AllowFn = AbilityBuilder<MongoAbility>['can'];

type ShareableSubject = Parameters<AllowFn>[1];

/**
 * Who may READ a shareable. `shared` is every share arm (owner, user and group shares, isGlobalRead).
 * `membership` is owner plus a users[] row that confers membership - the same predicate as
 * OrganizationModel's orgMembershipFilter / orgAclRowConfersMembership, which the REST org routes
 * scope by. Write, delete and share arms are the same for both.
 */
type ReadScope = 'shared' | 'membership';

function applyShareableArms(
  allow: AllowFn,
  user: Pick<IUserDocument, 'id' | 'groups'>,
  resource: ShareableSubject,
  readScope: ReadScope
) {
  const ownDocumentPermission: MongoQuery = { userId: user.id };

  allow(Permission.create, resource);

  if (readScope === 'shared') {
    allow(Permission.read, resource, { isGlobalRead: true });
  }
  allow(Permission.update, resource, { isGlobalWrite: true });

  [Permission.read, Permission.update, Permission.delete, Permission.share].forEach(permission => {
    allow(permission, resource, ownDocumentPermission);

    if (permission === Permission.read && readScope === 'membership') {
      allow(permission, resource, {
        users: { $elemMatch: { userId: user.id, permissions: { $in: [...ORG_MEMBERSHIP_ACL_PERMISSIONS] } } },
      });
      return;
    }

    // $elemMatch on both arms so the id and the permission must hold on the SAME entry. Dotted
    // `{ 'users.userId': ..., 'users.permissions': ... }` lets the two conditions be satisfied by
    // different array elements: a doc shared with alice (share only) and bob (read) would grant
    // alice read. The group arm has the same shape of cross-entry over-grant. Mirrors the
    // $elemMatch the fabFile search query already uses (fabFileSearchQuery.ts).
    const userWithPermissions: MongoQuery = {
      users: { $elemMatch: { userId: user.id, permissions: permission } },
    };
    // Read also honours an org-owned key's granted groups (readableGroupIds); every other
    // permission keeps the account's own memberships, so a key grant never confers write.
    const groupIds = permission === Permission.read ? readableGroupIds(user) : (user.groups ?? []);
    const groupWithPermissions: MongoQuery = {
      groups: { $elemMatch: { groupId: { $in: groupIds }, permissions: permission } },
    };
    allow(permission, resource, userWithPermissions);

    if (groupIds.length) {
      allow(permission, resource, groupWithPermissions);
    }
  });
}

/**
 * The shared user/group share arm, applied to every shareable resource except Organization (see
 * applyOrganizationShareableRules).
 *
 * Called from BOTH ability builders - this one and packages/server-utils/src/auth/ability.ts - so the two
 * cannot drift. They previously kept hand-copied duplicates, which is how a cross-entry over-grant
 * (dotted `users.userId` + `users.permissions` instead of `$elemMatch`) and a missing `Project`
 * resource each survived in one copy while the other was correct.
 *
 * The resource LIST stays with each caller rather than living here, because each builder registers
 * rules against the model objects it imported and CASL matches subjects by constructor - a shared
 * list would close over db-core's models and never match the client's. List drift is what the
 * structural test in ability.test.ts compares; body drift is now impossible.
 */
export function applySharedShareableRules(
  allow: AllowFn,
  user: Pick<IUserDocument, 'id' | 'groups'>,
  resources: readonly ShareableSubject[]
) {
  resources.forEach(resource => applyShareableArms(allow, user, resource, 'shared'));
}

/**
 * Read through a Space share, for a user whose request attached Space reach. Called from both
 * ability builders with the Session model each one imported; the condition is the one
 * SharableDocumentModel's read arms use.
 */
export function applySpaceShareReadRule(allow: AllowFn, user: object, session: ShareableSubject) {
  const condition = spaceShareReadCondition(user);
  if (condition) allow(Permission.read, session, condition as MongoQuery);
}

/**
 * Organization's share arms: the same as applySharedShareableRules except that read is
 * membership-only (no isGlobalRead, no group share), matching the REST org routes. Called from both
 * ability builders with the Organization model each one imported.
 */
export function applyOrganizationShareableRules(
  allow: AllowFn,
  user: Pick<IUserDocument, 'id' | 'groups'>,
  organization: ShareableSubject
) {
  applyShareableArms(allow, user, organization, 'membership');
}

export function defineAbilitiesFor(user: IUserDocument | undefined) {
  const { can: allow, cannot: deny, build } = new AbilityBuilder(createMongoAbility);

  if (user) {
    /*
      This causes a 503 error when trying to access the API:
      if (user.isAdmin) {
        allow('manage', 'all'); // Grants all permissions to admin users
      }
      */
    const ownDocumentPermission: MongoQuery = { userId: user.id };

    if (user.isAdmin) {
      allow('read', User);
      allow('update', User);
      allow('delete', User);
      allow('read', CounterLog);
    }

    // Admin Settings permissions
    if (user.isAdmin) {
      allow('create', AdminSettings);
      allow('read', AdminSettings);
      allow('update', AdminSettings);
      allow('delete', AdminSettings);

      allow('read', Organization);
      allow('update', Organization);
      allow('delete', Organization);

      allow('read', UserActivityCounter);
      allow('update', UserActivityCounter);
    }

    if (hasAdminPermission(user, 'settings:manage')) {
      allow('create', ModalModel);
      allow('update', ModalModel);
      allow('delete', ModalModel);
    }

    allow('read', UserActivityCounter, ownDocumentPermission);
    allow('update', UserActivityCounter, ownDocumentPermission);

    // Allow all users to read modals
    allow('read', ModalModel);

    // Grant 'readNonAdminSettings' permission for non-admin settings
    if (!user.isAdmin) {
      allow<MongoQuery>('read', AdminSettings, { isAdmin: false });
    }

    applySharedShareableRules(allow, user, [Session, FabFile, Project]);
    applySpaceShareReadRule(allow, user, Session);
    applyOrganizationShareableRules(allow, user, Organization);

    // Additional permissions for specific resources:
    allow('export', Session, ownDocumentPermission);
    // Mirrors the HTTP builder's FabFile export rule (packages/server-utils/src/auth/ability.ts).
    allow('export', FabFile, ownDocumentPermission);
    allow('clone', Session, ownDocumentPermission);

    // Accept and refuse invites
    allow<MongoQuery>(InvitePermission.acceptOrRefuse, Invite, {
      // Email: absent or matches user email
      $or: [{ 'recipients.pending': { $exists: false } }, { 'recipients.pending': user.email }],
      // Hasn't already accepted:
      'recipients.accepted': { $ne: user.email },
      // Isn't expired:
      expiresAt: { $gt: new Date() },
      // Has remaining uses:
      remaining: { $gt: 0 },
    });
    // Other Invite operations are handled from the `share` permission of the
    // associated shareable (IShareableDocument or Group).

    // Feedback permissions

    // Allow all users to create feedback
    allow(Permission.create, FeedbackModel);

    // Allow users to update their own feedback
    allow(Permission.update, FeedbackModel, {
      userId: user.id,
    });

    // Allow users to read back and retract their own feedback. Every condition here is INVISIBLE
    // to a by-class `can(action, FeedbackModel)` check, which reports true as soon as any rule for
    // the action exists - so a feedback route must authorize against the fetched document instance
    // or narrow the query with accessibleBy(). A by-class check grants every non-admin the admin
    // view. MUST STAY IN SYNC with the feedback rules in packages/server-utils/src/auth/ability.ts.
    allow(Permission.read, FeedbackModel, {
      userId: user.id,
    });

    allow(Permission.delete, FeedbackModel, {
      userId: user.id,
    });

    // Allow admins to read and delete any feedback
    if (user.isAdmin) {
      allow(Permission.read, FeedbackModel);
      allow(Permission.delete, FeedbackModel);
      allow(Permission.update, FeedbackModel);
    }

    // Allow admins to clone, delete and update sessions
    if (user.isAdmin) {
      allow(Permission.create, Session);
      allow(Permission.delete, Session);
      allow(Permission.update, Session);
      allow('clone', Session);
    }

    // Allow all users to read prompts
    allow(Permission.read, Prompt);

    // Prompt-library management: admin or developer (internal-staff bypass) - the
    // SAME rule as the HTTP ability (packages/server-utils/src/auth/ability.ts). Both
    // definitions previously gated on the literal 'Analyst' tag with no admin
    // fallback; unified 2026-07-08 so the Slack/queue paths that consume this
    // db-core ability match the HTTP path and no longer depend on a retired tag.
    if (user.isAdmin || hasDeveloperUserTag(user.tags)) {
      allow(Permission.create, Prompt);
      allow(Permission.update, Prompt);
      allow(Permission.delete, Prompt);
    }
  }
  deny(['read', 'update'], User, ['activityInsightsReportAdmissions', 'activityCounterWriteFence']);
  return build({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- CASL framework requires any for dynamic constructor types
    detectSubjectType: item => item.constructor as ExtractSubjectType<any>,
  });
}
