import { ExtractSubjectType, MongoAbility } from '@casl/ability';
import { AbilityBuilder, createMongoAbility, MongoQuery } from '@casl/ability';
import {
  applySharedShareableRules,
  applyOrganizationShareableRules,
  applySpaceShareReadRule,
} from '@bike4mind/database/ability';
import { Session } from '@bike4mind/database/models/auth/SessionModel';
import { UserActivityCounter } from '@bike4mind/database/models/auth/UserActivityCounterModel';
import { User } from '@bike4mind/database/models/auth/UserModel';
import { FabFile } from '@bike4mind/database/models/content/FabFileModel';
import { Memento } from '@bike4mind/database/models/content/MementoModel';
import { Project } from '@bike4mind/database/models/content/ProjectModel';
import { Prompt } from '@bike4mind/database/models/content/PromptModel';
import { Organization } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import { AdminSettings } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { CounterLog } from '@bike4mind/database/models/infra/ops/CounterLogModel';
import { FeedbackModel } from '@bike4mind/database/models/social/FeedbackModel';
import { Invite } from '@bike4mind/database/models/social/InviteModel';
import { ModalModel } from '@bike4mind/database/models/social/ModalModel';
import {
  InvitePermission,
  IUserDocument,
  ORG_ROLE_LIST_FIELDS,
  Permission,
  hasAdminPermission,
  hasDeveloperUserTag,
} from '@bike4mind/common';
import { Subscription } from '../models/Subscription';
import { SubscriptionOwnerType } from '../lib/subscriptions/types';

export type Ability = MongoAbility;
function defineAbilitiesFor(user: IUserDocument | undefined) {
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
      allow('manage', ModalModel); // Full management permissions for modal tool
      allow('manage', 'Modal'); // Allow the modal-tool API to check this permission
    }

    allow('read', UserActivityCounter, ownDocumentPermission);
    allow('update', UserActivityCounter, ownDocumentPermission);

    allow('read', ModalModel);

    // Allow all users to read settings, but only admins can modify them. modelListRevision and
    // modelAccessRevision are how an open tab learns its model list or model access changed: the
    // adminsettings subscription is scoped by this rule.
    allow('read', AdminSettings, {
      settingName: {
        $in: ['EnableMementos', 'EnableArtifacts', 'modelListRevision', 'modelAccessRevision'],
      },
    });
    if (user.isAdmin) {
      allow('update', AdminSettings);
      allow('create', AdminSettings);
      allow('delete', AdminSettings);
    }

    applySharedShareableRules(allow, user, [Session, FabFile, Project]);
    applySpaceShareReadRule(allow, user, Session);
    applyOrganizationShareableRules(allow, user, Organization);

    // Read and update the orgs the user administers as co-owner, manager or through a custom role with
    // `manageMembers` (but not billing-related fields).
    // Needs a roster row too, like canAdministerOrganization: a bare role-list entry is not a member.
    // Must stay in sync with ORG_ROLE_PERMISSIONS (b4m-core/common orgRoles.ts).
    // One rule per list: CASL's in-memory matcher does not evaluate `$or`.
    const administrators: MongoQuery[] = [
      { [ORG_ROLE_LIST_FIELDS.coOwner]: user.id },
      { [ORG_ROLE_LIST_FIELDS.manager]: user.id },
      { customRoles: { $elemMatch: { memberUserIds: user.id, permissions: 'manageMembers' } } },
    ];
    for (const holdsRole of administrators) {
      const administers: MongoQuery = { ...holdsRole, users: { $elemMatch: { userId: user.id } } };
      allow(Permission.read, Organization, administers);
      allow(Permission.update, Organization, administers);
      allow('addUser', Organization, administers);
      allow('removeUser', Organization, administers);
    }
    allow('export', Session, ownDocumentPermission);
    // Own documents only: the knowledge-files export route zips exactly what this scopes, and
    // widening it to the share arm would bundle other people's files into the caller's archive.
    // No admin branch, matching the Session rule above. MUST STAY IN SYNC with the db-core copy.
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

    allow(Permission.create, FeedbackModel);

    allow(Permission.update, FeedbackModel, {
      userId: user.id,
    });

    // A reporter can read back and retract their own reports. Every condition below is INVISIBLE
    // to a by-class `can(action, FeedbackModel)` check, which reports true as soon as any rule for
    // the action exists - so a feedback route must authorize against the fetched document instance
    // (see feedback/[id]/read.ts, update.ts, delete.ts) or narrow the query with accessibleBy()
    // (see feedback/index.ts). A by-class check here would grant every non-admin the admin view.
    // MUST STAY IN SYNC with the feedback rules in packages/database/src/utils/ability.ts.
    allow(Permission.read, FeedbackModel, {
      userId: user.id,
    });

    allow(Permission.delete, FeedbackModel, {
      userId: user.id,
    });

    if (user.isAdmin) {
      allow(Permission.read, FeedbackModel);
      allow(Permission.delete, FeedbackModel);
      allow(Permission.update, FeedbackModel);

      allow(Permission.create, Session);
      allow(Permission.delete, Session);
      allow(Permission.update, Session);
      allow('clone', Session);
    }
    allow(Permission.read, Prompt);

    allow(Permission.read, Subscription, {
      ownerType: SubscriptionOwnerType.User,
      ownerId: user.id,
    });

    if (user.isAdmin) {
      allow(Permission.read, Subscription);
    }

    allow(Permission.delete, Memento, { userId: user.id });
    allow('deleteMany', Memento, { userId: user.id });

    // Prompt-library management: admin or developer (internal-staff bypass, matching
    // every other product gate in this codebase - see hasDeveloperUserTag). Previously
    // gated on the literal 'Analyst' tag with NO admin fallback (a codebase outlier);
    // replaced 2026-07-08 after confirming every current holder was already admin AND
    // developer, so this changes nothing for existing users.
    if (user.isAdmin || hasDeveloperUserTag(user.tags)) {
      allow(Permission.create, Prompt);
      allow(Permission.update, Prompt);
      allow(Permission.delete, Prompt);
    }
  }
  deny(['read', 'update'], User, ['activityInsightsReportAdmissions', 'activityCounterWriteFence']);
  return build({
    detectSubjectType: item => item.constructor as ExtractSubjectType<any>,
  });
}

export default defineAbilitiesFor;
