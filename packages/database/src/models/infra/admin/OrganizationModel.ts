import '../../../registerMongoosePlugins';
import {
  ACCOUNT_SEGMENTS,
  type AccountSegment,
  getMemberCreditPeriodStart,
  IOrganizationDocument,
  IOrganizationRepository,
  IUserShare,
  ORGANIZATION_SUBSCRIPTION_MAX_SEATS,
  ORG_MEMBERSHIP_ACL_PERMISSIONS,
  ORG_CUSTOM_ROLE_LIMIT,
  ORG_ROLE_LIST_FIELDS,
  type OrgCustomRole,
  type OrgPermission,
  type OrgRoleRef,
  isAssignableBuiltInOrgRole,
  orgRoleHasPermission,
  OrgMemberPopulation,
  orgAclRowConfersMembership,
  DEFAULT_ORGANIZATION_STORAGE_LIMIT_MB,
  ConcurrencyConflictError,
} from '@bike4mind/common';
import mongoose, { type ClientSession, HydratedDocument, Model, Schema } from 'mongoose';
import { softDeletePlugin } from '../../../utils/mongo';
import { incrementCreditsCapped } from '../../../utils/cappedCreditIncrement';
import BaseRepository from '@bike4mind/db-core';
import { escapeRegex } from '@bike4mind/utils/escapeRegex';
import { ShareableDocumentRepository, ShareableDocumentSchema } from '../../content/SharableDocumentModel';
import User from '../../auth/UserModel';
import { Logger } from '@bike4mind/observability';

export interface IOrganizationObject extends HydratedDocument<IOrganizationDocument> {}

interface IOrganizationModel extends Model<IOrganizationDocument, {}> {
  isNew: boolean;
  // Accepts a targeted partial (id + only the changed fields), not just a whole document -
  // the static below just $sets whatever it is handed, and passing a partial is how callers
  // avoid reverting a concurrent write to fields they did not touch.
  update: (organization: Partial<IOrganizationDocument> & { id: string }) => Promise<unknown>;
}

// The users[] ACL permission values that constitute org membership, from the one shared definition
// (see the constant for why 'write' counts and why it is not a Permission enum member). Consumed
// here only by orgMembershipFilter below, which is what keeps this file's two call sites agreeing;
// shared with the engine's derived member counts (assembleLakeAccessView's org holderCount), which
// must count exactly the members this gate admits.
const MEMBER_PERMISSIONS = ORG_MEMBERSHIP_ACL_PERMISSIONS;

const ORG_ROLE_LISTS = Object.entries(ORG_ROLE_LIST_FIELDS) as [
  keyof typeof ORG_ROLE_LIST_FIELDS,
  (typeof ORG_ROLE_LIST_FIELDS)[keyof typeof ORG_ROLE_LIST_FIELDS],
][];

type StorageSnapshot = Pick<IOrganizationDocument, 'storageLimit' | 'storageLimitOverride' | 'planStorageLimit'> & {
  __v?: number;
};
const STORAGE_SNAPSHOT_FIELDS = ['storageLimitOverride', 'planStorageLimit', 'storageLimit', '__v'] as const;
const STORAGE_SNAPSHOT_PROJECTION = { storageLimitOverride: 1, planStorageLimit: 1, storageLimit: 1, __v: 1 };
const STORAGE_LIMIT_UPDATE_ATTEMPTS = 3;

function storageSnapshotFilter(snapshot: StorageSnapshot): mongoose.QueryFilter<IOrganizationDocument> {
  return {
    $and: STORAGE_SNAPSHOT_FIELDS.map(field =>
      Object.hasOwn(snapshot, field)
        ? { [field]: { $eq: snapshot[field], $exists: true } }
        : { [field]: { $exists: false } }
    ),
  };
}

function captureLegacyStorageOverride(snapshot: StorageSnapshot): number | null {
  if (Object.hasOwn(snapshot, 'storageLimitOverride')) return snapshot.storageLimitOverride ?? null;
  // Even an explicitly null plan retires the legacy effective-limit fallback.
  if (Object.hasOwn(snapshot, 'planStorageLimit')) return null;
  return snapshot.storageLimit ?? null;
}

/**
 * THE org-membership predicate: billing owner OR a users[] ACL row granting read/write.
 *
 * Both call sites must describe the same membership or an org becomes selectable-but-unreadable:
 * `search()` backs the account-switcher list, which is where BOTH data-lake write paths (create and
 * visibility promotion, via `resolveActiveOrg`) get the org id they stamp, while
 * `findMembershipOrgIds` backs the read scope (`AccessContext.organizationIds`) that decides which
 * org lakes list. #1648 was exactly that disagreement - a lake created in the
 * switched-to org was invisible in its creator's own manager - so the shape lives here once rather
 * than as two hand-synced `$or` blocks that a new arm could widen on one side only.
 *
 * Deliberately NO groups arm, unlike the shareable ACL (`findAccessibleById`) that the write-side
 * `resolveActiveOrg` validates against; see that function's note on the wider write predicate.
 *
 * Deliberately NO adminUserIds arm either, and #2005 is the reason to keep it that way:
 * org-admin rights DO grant lake visibility, but they earn it through `AccessContext
 * .administeredOrgIds` (`findIdsWithAdminRights` -> the org-admin arm of `findAccessible`), not by
 * being folded in here. Widening this predicate would reach the switcher and therefore
 * `resolveActiveOrg`, turning "may administer that org" into "may write as that org" - a privilege
 * change, not a visibility fix. Admin rights and membership are meant to be different sets.
 */
const orgMembershipFilter = (userId: string): Record<string, unknown> => ({
  $or: [{ userId }, { users: { $elemMatch: { userId, permissions: { $in: MEMBER_PERMISSIONS } } } }],
});

/**
 * The orgs where `userId`'s own role grants `permission`: the Mongo twin of `orgMemberHasPermission`
 * (constants/orgRoles.ts). Relies on the role lists being disjoint (setMemberRole), so an arm need not
 * rule out a higher role. Every arm is indexed, which is what lets Mongo index-union the `$or`.
 */
const orgPermissionFilter = (userId: string, permission: OrgPermission): Record<string, unknown> => ({
  $or: [
    { userId },
    ...ORG_ROLE_LISTS.filter(([role]) => orgRoleHasPermission(role, permission)).map(([, field]) => ({
      [field]: userId,
      'users.userId': userId,
    })),
    {
      customRoles: { $elemMatch: { memberUserIds: userId, permissions: permission } },
      'users.userId': userId,
    },
  ],
});

/** Pipeline expression: `customRoles` with `userId` holding `roleId` and no other custom role (none for null). */
const customRolesWithHolder = (userId: string, roleId: string | null) => {
  const others = {
    $filter: {
      input: { $ifNull: ['$$role.memberUserIds', []] },
      as: 'holder',
      cond: { $ne: [{ $toString: '$$holder' }, userId] },
    },
  };
  return {
    $map: {
      input: { $ifNull: ['$customRoles', []] },
      as: 'role',
      in: {
        $mergeObjects: [
          '$$role',
          {
            memberUserIds: roleId
              ? { $cond: [{ $eq: ['$$role.id', { $literal: roleId }] }, { $concatArrays: [others, [userId]] }, others] }
              : others,
          },
        ],
      },
    },
  };
};

const OrganizationSchema = new Schema<IOrganizationDocument>(
  {
    ...ShareableDocumentSchema,
    name: {
      type: String,
      required: true,
    },
    personal: {
      type: Boolean,
      default: true,
    },
    description: {
      type: String,
      required: false,
    },
    billingContact: {
      type: String,
      required: false,
    },
    seats: {
      type: Number,
      default: 10,
    },
    userId: {
      type: String,
      required: true,
    },
    // Group-type keys this org may have (platform-admin writes only). Default empty = fail-closed.
    allowedGroupTypes: { type: [String], default: [] },
    // See IOrganization.accountSegment. No default: absent reads as customer.
    accountSegment: { type: String, required: false, enum: [...ACCOUNT_SEGMENTS] },
    // Org managers appointed by the billing owner / platform admin (not a Permission verb). Each also
    // holds a users[] row, which the authority checks require (hasOrgPermission, orgRoles.ts).
    adminUserIds: { type: [String], default: [] },
    // Co-owners and billing managers (orgRoles.ts). Same users[]-row requirement.
    coOwnerUserIds: { type: [String], default: [] },
    billingManagerUserIds: { type: [String], default: [] },
    // The team's own roles (orgCustomRoles.ts). `permissions` has no enum: one retired from ORG_PERMISSIONS
    // must not make the org unsaveable, and readers ignore it (customRolePermissions).
    customRoles: {
      type: [
        new Schema<OrgCustomRole>(
          {
            id: { type: String, required: true },
            name: { type: String, required: true },
            description: { type: String, default: '' },
            permissions: { type: [String], default: [] },
            memberUserIds: { type: [String], default: [] },
          },
          { _id: false, id: false }
        ),
      ],
      default: [],
    },
    // See IOrganization.slug. No default: orgs without one are left out of the partial unique index.
    slug: { type: String, required: false },
    officialPublishing: {
      type: new Schema(
        { enabled: { type: Boolean, required: true }, verifiedAt: { type: Date, default: null } },
        { _id: false }
      ),
      default: undefined,
    },
    // Publish-as-org grant on top of the owner; an entry counts only with a users[] row.
    publisherUserIds: { type: [String], default: [] },
    removedUserIds: { type: [String], default: [] },
    // `users[]` (the shareable ACL, from IShareableDocument) is AUTHORITATIVE for org membership -
    // every membership check reads it. `userDetails[]` below is a per-member credit side-table
    // (usedCredits / lastCreditUsedAt), NOT a membership list; keep the two in sync but never treat
    // userDetails as the source of truth for "is X a member" (org-groups #1173).
    userDetails: [
      {
        id: {
          type: String,
          required: true,
        },
        email: {
          type: String,
          required: true,
        },
        name: {
          type: String,
          required: true,
        },
        usedCredits: {
          type: Number,
          default: 0,
        },
        lastCreditUsedAt: {
          type: Date,
          default: null,
        },
        // Start of the UTC month `usedCredits` belongs to; missing/older reads as 0 spent.
        periodStart: {
          type: Date,
          default: null,
        },
        // Per-member monthly cap overriding the org's `maxCreditsPerMember`; null inherits it.
        maxCredits: {
          type: Number,
          default: null,
        },
      },
    ],
    currentCredits: {
      type: Number,
      default: 0,
      required: false,
    },
    lastCreditsPurchasedAt: {
      type: Date,
      default: null,
      required: false,
    },
    logoFileId: {
      type: Schema.Types.ObjectId,
      ref: 'AppFile',
    },
    stripeCustomerId: {
      type: String,
      required: false,
      default: null,
    },
    // MB. Stored effective limit (override, else plan, else default); written only by setPlanStorageLimit
    // and setStorageLimitOverride. No schema default so an unset limit tracks DEFAULT_ORGANIZATION_STORAGE_LIMIT_MB.
    storageLimit: { type: Number, min: 0 },
    storageLimitOverride: { type: Number, min: 0 },
    planStorageLimit: { type: Number, min: 0 },
    // Bytes owned by the org; written only through incrementCurrentStorage and the reconciliation's
    // setCurrentStorageIfUnchanged.
    currentStorageSize: { type: Number, min: 0 },
    /**
     * Organization-wide system prompt applied to all team-member conversations. Lets
     * enterprise customers set domain-specific context that overrides model training
     * biases (e.g., a company focused on lunar space elevators).
     */
    systemPrompt: {
      type: String,
      default: '',
      maxlength: 10000, // ~2500 tokens
    },
    preferredModel: { type: String },
    temperature: { type: Number, min: 0, max: 2 },
    maxTokens: { type: Number, min: 1, max: 200000 },
    maxCreditsPerMember: { type: Number, required: false },
    serviceAccountUserId: { type: String, required: false },
    redactPushContent: { type: Boolean, default: false },
    // Preserve raw shapes: [String] casting could repair a corrupt restriction before fail-closed validation.
    // Writes use OrgModelPolicySchema; every reader must use readOrgModelPolicy.
    modelPolicy: { type: Schema.Types.Mixed, required: false, default: undefined },
    budgetAlerts: {
      type: new Schema(
        {
          enabled: { type: Boolean, default: false },
          monthlyBudgetCredits: { type: Number, default: null },
          percentThresholds: { type: [Number], default: [] },
          lowBalanceCredits: { type: Number, default: null },
        },
        { _id: false }
      ),
      required: false,
    },
    sharingPolicy: {
      type: new Schema(
        {
          allowPublicLinks: { type: Boolean, required: true },
          allowExternalSharing: { type: Boolean, required: true },
          allowedDomains: { type: [String], default: [] },
        },
        { _id: false }
      ),
      default: undefined,
    },
    mfaPolicy: {
      type: new Schema(
        { required: { type: Boolean, default: false }, graceEndsAt: { type: Date, default: null } },
        { _id: false }
      ),
      default: undefined,
    },
    retentionPolicy: {
      type: new Schema(
        {
          chats: { type: Number, min: 1, max: 36500, default: null },
          files: { type: Number, min: 1, max: 36500, default: null },
          media: { type: Number, min: 1, max: 36500, default: null },
        },
        { _id: false }
      ),
      default: undefined,
    },
    retentionVersion: { type: Number, default: 0 },
  },
  {
    virtuals: true,
    timestamps: true,
    toJSON: {
      virtuals: true,
    },
    toObject: {
      virtuals: true,
    },
    statics: {
      update: function (organization: Partial<IOrganizationDocument> & { id: string }) {
        return this.updateOne({ _id: organization.id }, { $set: organization });
      },
    },
  }
);

// Server-owned lifetime grant budget. Kept outside the public organization shape;
// no API accepts writes to it. Missing values are initialized from existing grants.
OrganizationSchema.path('signupGrantUnlockCount', { type: Number, min: 0, select: false });
// Same, for organization invite bonuses: bounded by seats in apps/client/server/credits/orgInviteBonus.ts.
OrganizationSchema.path('signupInviteBonusCount', { type: Number, min: 0, select: false });
OrganizationSchema.path('retentionSweepRevision', { type: Number, select: false });
OrganizationSchema.path('retentionLastSweptAt', { type: Date, select: false });

OrganizationSchema.virtual('logo', {
  ref: 'AppFile',
  localField: 'logoFileId',
  foreignField: '_id',
  justOne: true,
});

// Default seats are applied by the organization manager / creating action, not a pre('save')
// hook - keep schema-side side effects out of the model so the source of the value is explicit.

OrganizationSchema.plugin(softDeletePlugin);

// Per CLAUDE.md MongoDB guideline: performance indexes declared together here,
// never as `index: true` on field definitions. `userId` (billing owner) and
// the role lists back the arms of `orgPermissionFilter`'s `$or` (#1668), which are on the hot path of every `/api/skills` list call and every non-admin
// data-lake request - Mongo index-unions an `$or` only when EVERY branch is index-supported, so
// without all of them the org-admin resolution would plan a full `organizations` collscan.
OrganizationSchema.index({ userId: 1 });
OrganizationSchema.index({ name: 1 }, { collation: { locale: 'en', strength: 2 }, name: 'organization_name_ci' });
OrganizationSchema.index({ stripeCustomerId: 1 }, { name: 'organization_stripeCustomerId' });
// Backs findMembershipOrgIds' reverse lookup (users[] ACL by member) - previously every
// membership question collscanned. The owner arm rides the existing { userId: 1 } index.
OrganizationSchema.index({ 'users.userId': 1 });
OrganizationSchema.index({ adminUserIds: 1 });
OrganizationSchema.index({ coOwnerUserIds: 1 });
// Keeps the account-erasure `$or` (purgeAccountContent) index-unioned now that it has a billing-manager arm.
OrganizationSchema.index({ billingManagerUserIds: 1 });
// Backs the custom-role arm of `orgPermissionFilter`, and of the account-erasure `$or`.
OrganizationSchema.index({ 'customRoles.memberUserIds': 1 });
// One feed address per org. Partial on string type so the many orgs without a slug do not collide on null.
OrganizationSchema.index(
  { slug: 1 },
  { name: 'organization_slug_unique', unique: true, partialFilterExpression: { slug: { $type: 'string' } } }
);
// Same reason as billingManagerUserIds: keeps the account-erasure `$or` index-unioned.
OrganizationSchema.index({ publisherUserIds: 1 });
OrganizationSchema.index(
  { personal: 1, retentionLastSweptAt: 1, _id: 1 },
  { name: 'retention_opted_in_sweep', partialFilterExpression: { retentionVersion: { $gt: 0 } } }
);

export const Organization =
  (mongoose.models.Organization as IOrganizationModel) ??
  mongoose.model<IOrganizationDocument, IOrganizationModel>('Organization', OrganizationSchema);

export class OrganizationRepository extends BaseRepository<IOrganizationDocument> implements IOrganizationRepository {
  shareable: IOrganizationRepository['shareable'];

  constructor(
    private organizationModel: IOrganizationModel,
    extensions: {
      shareable: IOrganizationRepository['shareable'];
    }
  ) {
    super(organizationModel);
    this.shareable = extensions.shareable;
  }

  /**
   * Soft-deletes the org and, in the same write, frees its feed address and turns official publishing off,
   * so a deleted org neither keeps /o/{slug} nor blocks another org from taking it.
   */
  async delete(id: string): Promise<unknown> {
    return this.organizationModel.updateOne(
      { _id: id, deletedAt: null },
      {
        $set: { deletedAt: new Date(), 'officialPublishing.enabled': false },
        $unset: { slug: '' },
      },
      { runValidators: true }
    );
  }

  async findByStripeCustomerId(stripeCustomerId: string): Promise<IOrganizationDocument | null> {
    return this.organizationModel.findOne({ stripeCustomerId });
  }

  async setPlanStorageLimit(organizationId: string, limitMb: number): Promise<boolean> {
    if (!mongoose.isValidObjectId(organizationId)) return false;
    for (let attempt = 0; attempt < STORAGE_LIMIT_UPDATE_ATTEMPTS; attempt += 1) {
      const snapshot = await this.organizationModel
        .findById(organizationId, STORAGE_SNAPSHOT_PROJECTION)
        .lean<StorageSnapshot | null>();
      if (!snapshot) return false;
      const override = captureLegacyStorageOverride(snapshot);
      const updated = await this.organizationModel.findOneAndUpdate(
        { _id: organizationId, ...storageSnapshotFilter(snapshot) },
        {
          $set: { storageLimitOverride: override, planStorageLimit: limitMb, storageLimit: override ?? limitMb },
          $inc: { __v: 1 },
        },
        { returnDocument: 'after', runValidators: true }
      );
      if (updated) return true;
    }
    throw new ConcurrencyConflictError('Organization', { organizationId });
  }

  async setStorageLimitOverride(organizationId: string, limitMb: number | null): Promise<IOrganizationDocument | null> {
    for (let attempt = 0; attempt < STORAGE_LIMIT_UPDATE_ATTEMPTS; attempt += 1) {
      const snapshot = await this.organizationModel
        .findById(organizationId, STORAGE_SNAPSHOT_PROJECTION)
        .lean<StorageSnapshot | null>();
      if (!snapshot) return null;
      const updated = await this.organizationModel.findOneAndUpdate(
        { _id: organizationId, ...storageSnapshotFilter(snapshot) },
        {
          $set: {
            storageLimitOverride: limitMb,
            storageLimit: limitMb ?? snapshot.planStorageLimit ?? DEFAULT_ORGANIZATION_STORAGE_LIMIT_MB,
          },
          $inc: { __v: 1 },
        },
        { returnDocument: 'after', runValidators: true }
      );
      if (updated) return updated.toJSON();
    }
    throw new ConcurrencyConflictError('Organization', { organizationId });
  }

  /** Seat counts keyed by Stripe customer id, in one query. Not on the interface: only the billing reconciliation needs it. */
  async findSeatsByStripeCustomerIds(stripeCustomerIds: string[]): Promise<Map<string, number>> {
    if (stripeCustomerIds.length === 0) return new Map();
    const orgs = await this.organizationModel
      .find({ stripeCustomerId: { $in: stripeCustomerIds } }, { stripeCustomerId: 1, seats: 1 })
      .lean();
    return new Map(orgs.map(org => [org.stripeCustomerId as string, org.seats as number]));
  }

  /**
   * `session` lets a caller that charges inside a transaction (the S3 charge's compare-and-set claim,
   * the delete routes) move the org counter atomically with the row write. Not on the interface:
   * services stay transaction-agnostic.
   */
  async incrementCurrentStorage(organizationId: string, bytes: number, session?: ClientSession): Promise<void> {
    await this.organizationModel.findByIdAndUpdate(
      organizationId,
      [
        {
          $set: {
            currentStorageSize: { $max: [0, { $add: [{ $ifNull: ['$currentStorageSize', 0] }, bytes] }] },
          },
        },
      ],
      { ...(session ? { session } : {}), updatePipeline: true }
    );
  }

  async setCurrentStorageIfUnchanged(organizationId: string, expected: number, next: number): Promise<boolean> {
    // `null` also matches a missing field, which every reader treats as 0.
    const counterFilter = expected === 0 ? { $in: [0, null] } : expected;
    const res = await this.organizationModel.updateOne(
      { _id: organizationId, currentStorageSize: counterFilter },
      { $set: { currentStorageSize: Math.max(0, next) } }
    );
    return res.matchedCount === 1;
  }

  async findCurrentStorageSize(organizationId: string): Promise<number | null> {
    if (!mongoose.isValidObjectId(organizationId)) return null;
    const row = await this.organizationModel
      .findById(organizationId, { currentStorageSize: 1 })
      .lean<{ currentStorageSize?: number | null }>();
    return row ? (row.currentStorageSize ?? 0) : null;
  }

  async listOrganizationIdsAfter(afterId: string | null, limit: number): Promise<string[]> {
    const rows = await this.organizationModel
      .find(afterId ? { _id: { $gt: afterId } } : {}, { _id: 1 })
      .sort({ _id: 1 })
      .limit(limit)
      .lean<Array<{ _id: unknown }>>();
    return rows.map(row => String(row._id));
  }

  /**
   * Atomically increment the credits of an organization
   * @param organizationId - The ID of the organization
   * @param amount - The amount to increment by (can be negative for decrements)
   * @returns The updated organization document
   */
  async incrementCredits(organizationId: string, amount: number): Promise<IOrganizationDocument | null> {
    return this.organizationModel.findByIdAndUpdate(
      organizationId,
      { $inc: { currentCredits: amount } },
      { returnDocument: 'after' }
    );
  }

  /** See ICreditHolderCappedIncrement. */
  async incrementCreditsCapped(
    organizationId: string,
    credits: number,
    cap: number,
    options: Parameters<IOrganizationRepository['incrementCreditsCapped']>[3]
  ) {
    return incrementCreditsCapped(this.organizationModel, organizationId, credits, cap, options);
  }

  /** Same contract as UserRepository.decrementCreditsFloored, against the org pool. */
  async decrementCreditsFloored(organizationId: string, credits: number): Promise<number> {
    const available = { $max: [{ $ifNull: ['$currentCredits', 0] }, 0] };
    const before = await this.organizationModel.findOneAndUpdate(
      { _id: organizationId },
      [
        {
          $set: {
            currentCredits: { $subtract: [{ $ifNull: ['$currentCredits', 0] }, { $min: [credits, available] }] },
          },
        },
      ],
      { returnDocument: 'before', projection: { currentCredits: 1 }, updatePipeline: true }
    );
    if (!before) return 0;
    return Math.min(credits, Math.max(before.currentCredits ?? 0, 0));
  }

  /**
   * Atomically add a member and raise the seat ceiling to fit, in ONE updateOne
   * (aggregation pipeline) - the domain-signup auto-add path for orgs NOT billed through Stripe
   * (#1239). Concurrency-safe by construction:
   *  - the `users.userId != member` filter is idempotent (a racing duplicate add matches no
   *    doc and returns null), and
   *  - `seats` is raised with `$max` to the POST-add owner-inclusive team size (`$size users + 2`:
   *    the owner is not a `users[]` row but still holds a seat, plus the member being added), the
   *    same owner-inclusive accounting `addMember`/`validateSeatChange` use (#1423). Never blindly
   *    incremented - so N racing joins land N members with `seats` equal to that size, never a
   *    double-raise past it.
   *
   * `deletedAt: null` keeps the write off a soft-deleted org, so a delete landing between the
   * caller's read and this write cannot grow a dead org's ceiling. softDeletePlugin's update hook
   * adds the same filter; this one is redundant but keeps the guarantee visible here.
   *
   * Returns the PRE-image ({ returnDocument: 'before' }) - the caller derives before/after seats from this one
   * atomically-matched document rather than from an earlier read, so two racers can't report
   * overlapping ranges. Null means the user is already a member (the guard), the org is gone, or the
   * org is at `ORGANIZATION_SUBSCRIPTION_MAX_SEATS` (see CLAMP below).
   * `$$NOW` stamps `updatedAt` since a pipeline update bypasses Mongoose's timestamp hook.
   *
   * NOTE (Stripe): this deliberately does NOT touch `subscriptions.quantity` or Stripe's billed
   * quantity, so it must never run for a Stripe-billed org - a raise it doesn't know about would be
   * force-reverted by the next `customer.subscription.updated` webhook. `applyPartnerRuleMembership`
   * routes Stripe-billed orgs to `addMemberIfUnderCeiling` instead.
   *
   * CLAMP (#1424): the `$size(users) < MAX_SEATS - 1` guard caps the raise at the ceiling. MAX is an
   * owner-inclusive ceiling (`validateSeatChange` clamps the owner+members+pending floor at it), so the
   * post-add owner-inclusive size (`$size users + 2`) must stay <= MAX, i.e. pre-add members must be
   * < MAX - 1 (#1423). Without a clamp a full org grew a `seats` floor above
   * `ORGANIZATION_SUBSCRIPTION_MAX_SEATS`, wedging every later `setSeats`. At the ceiling the add
   * matches no doc and returns null - the caller routes that to the same 'at-capacity' outcome the
   * Stripe path already uses (an admin is alerted to add seats), rather than raising past the ceiling.
   * `maxSeats` is the caller-resolved `teamPlanMaxSeats` setting; the constant is only the fallback.
   */
  async addMemberRaisingSeats(
    organizationId: string,
    member: IUserShare,
    maxSeats: number = ORGANIZATION_SUBSCRIPTION_MAX_SEATS
  ): Promise<IOrganizationDocument | null> {
    return this.organizationModel.findOneAndUpdate(
      {
        _id: organizationId,
        deletedAt: null,
        'users.userId': { $ne: member.userId },
        $expr: { $lt: [{ $size: '$users' }, maxSeats - 1] },
      },
      [
        {
          $set: {
            users: { $concatArrays: ['$users', [member]] },
            seats: { $max: ['$seats', { $add: [{ $size: '$users' }, 2] }] },
            updatedAt: '$$NOW',
          },
        },
      ],
      { returnDocument: 'before', updatePipeline: true }
    );
  }

  /**
   * Atomically add a member ONLY if it fits under the current seat ceiling, never raising it - the
   * domain-signup auto-add path for Stripe-billed orgs (#1239). Raising a Stripe org's ceiling out
   * of band would desync the billed quantity and get force-reverted by the next subscription
   * webhook, so such an org keeps its ceiling and a candidate past it is rejected (the caller then
   * alerts an admin to add seats through the billing-aware path).
   *
   * The `$expr` capacity guard (`$size users + 1 < seats`: owner + members must leave room for one
   * more, the same owner-inclusive accounting `addMember`/`validateSeatChange` use, #1423) is
   * evaluated inside the atomic match, so the fit check can't race the write. Organization invite
   * accept (sharingService/accept.ts) also joins through here; a share-link accept passes
   * `reservedSeats` so seats promised to outstanding named invites stay free.
   * Returns the PRE-image ({ returnDocument: 'before' }); null means already a member, org gone, OR at capacity -
   * the caller re-reads to tell those apart.
   */
  async addMemberIfUnderCeiling(
    organizationId: string,
    member: IUserShare,
    reservedSeats = 0
  ): Promise<IOrganizationDocument | null> {
    return this.organizationModel.findOneAndUpdate(
      {
        _id: organizationId,
        deletedAt: null,
        'users.userId': { $ne: member.userId },
        $expr: { $lt: [{ $add: [{ $size: '$users' }, 1, Math.max(0, reservedSeats)] }, '$seats'] },
      },
      [
        {
          $set: {
            users: { $concatArrays: ['$users', [member]] },
            updatedAt: '$$NOW',
          },
        },
      ],
      { returnDocument: 'before', updatePipeline: true }
    );
  }

  /**
   * Search for organizations with filtering, sorting, and pagination
   *
   * @param options - Search options
   * @returns Paginated result of organizations
   */
  async search(
    query: string,
    filters: { personal?: boolean; name?: string; userId?: string },
    pagination: { page: number; limit: number },
    orderBy: { field: keyof IOrganizationDocument; direction: 'asc' | 'desc' }
  ): Promise<{
    data: IOrganizationDocument[];
    hasMore: boolean;
    total: number;
  }> {
    const q: Record<string, unknown> = {};

    if (query) {
      q.$or = [
        { name: { $regex: escapeRegex(query), $options: 'si' } },
        { description: { $regex: escapeRegex(query), $options: 'si' } },
      ];
    }

    if (filters) {
      if (filters.personal !== undefined) {
        q.personal = filters.personal;
      }

      if (filters.name) {
        q.name = { $regex: escapeRegex(filters.name), $options: 'i' };
      }

      if (filters.userId) {
        q.$and = [orgMembershipFilter(filters.userId)];

        if (q.$or) {
          (q.$and as unknown[]).push({ $or: q.$or });
          delete q.$or; // Remove the $or field to avoid conflicts
        }
      }
    }

    const page = pagination.page || 1;
    const limit = pagination.limit || 10;

    const sortField = orderBy.field || 'name';
    const sortDirection = orderBy.direction || 'asc';

    const skip = (page - 1) * limit;

    const sort: Record<string, 1 | -1> = {
      [sortField]: sortDirection === 'asc' ? 1 : -1,
    };

    const organizations = await this.organizationModel
      .find(q)
      .sort(sort)
      .skip(skip)
      .limit(limit + 1);

    const total = await this.organizationModel.countDocuments(q);

    const hasMore = organizations.length === limit + 1;
    if (hasMore) organizations.pop();

    return {
      data: organizations,
      hasMore,
      total,
    };
  }

  async findByIdAndUserId(id: string, userId: string): Promise<IOrganizationDocument | null> {
    const result = await this.organizationModel.findOne({ _id: id, userId });
    return result?.toObject() || null;
  }

  /**
   * IDs of every organization where the user's own role grants `permission`. Used to surface
   * org-scoped resources - e.g. org-scoped skills - to the people who can manage them,
   * without widening visibility to all members. Returns a bare id list
   * (projection-only) so callers can feed it straight into an `$in` filter.
   */
  async findIdsAdministeredBy(userId: string, permission: OrgPermission): Promise<string[]> {
    const orgs = await this.organizationModel.find(orgPermissionFilter(userId, permission)).select('_id').lean();
    return orgs.map(org => org._id.toString());
  }

  async findMembershipOrgIds(userId: string): Promise<string[]> {
    const docs = await this.organizationModel.find(orgMembershipFilter(userId), { _id: 1 }).lean();
    return docs.map(d => String(d._id));
  }

  /** Whether some live organization counts both users as members, by the findMembershipOrgIds predicate. */
  async sharesMembership(userId: string, otherUserId: string): Promise<boolean> {
    const shared = await this.organizationModel.exists({
      $and: [orgMembershipFilter(userId), orgMembershipFilter(otherUserId)],
    });
    return shared !== null;
  }

  /**
   * Membership (owner + users[] ACL) widened with coOwnerUserIds and adminUserIds, so a co-owner or
   * manager without a member row still resolves the org plan. Plan resolution only: deliberately a
   * separate method so `findMembershipOrgIds` (data access) does not widen. Every arm is indexed.
   */
  async findPlanHolderOrgIds(userId: string): Promise<string[]> {
    const docs = await this.organizationModel
      .find(
        {
          $or: [...(orgMembershipFilter(userId).$or as object[]), { coOwnerUserIds: userId }, { adminUserIds: userId }],
        },
        { _id: 1 }
      )
      .lean();
    return docs.map(d => String(d._id));
  }

  /**
   * The forward direction of findMembershipOrgIds: who the org's members are, for scoping a report
   * over content those members authored. Reconciles the two populations rather than choosing one -
   * see OrgMemberPopulation for why they differ and what each one-sided list means.
   *
   * The ACL arm reuses orgAclRowConfersMembership, the in-memory twin of orgMembershipFilter's
   * $elemMatch, so this method and the reverse lookup read one definition of what a users[] row has
   * to grant. Both exclusions the predicate documents (no groups arm, no adminUserIds arm) are
   * inherited as-is: a manager without a member row reaches the report through the stamp arm, as
   * stampOnly, not by widening what membership means.
   */
  async findMemberUserIds(organizationId: string): Promise<OrgMemberPopulation> {
    const empty: OrgMemberPopulation = { userIds: [], aclOnly: [], stampOnly: [] };
    // Guarded rather than cast: a non-ObjectId id would otherwise raise a Mongoose CastError out
    // of the findOne below.
    if (!mongoose.isValidObjectId(organizationId)) return empty;

    // Not "authors": this is the User.organizationId pointer set, which is what a future write
    // would stamp. Someone can author rows stamped here and still be absent from it.
    const [org, pointedAtOrg] = await Promise.all([
      this.organizationModel.findOne({ _id: organizationId }, { userId: 1, users: 1 }).lean(),
      User.find({ organizationId }, { _id: 1 }).lean(),
    ]);
    // softDeletePlugin hooks the find, so a soft-deleted org answers empty here - the same answer
    // the reverse lookup gives. The route has already 404'd by the time this runs.
    if (!org) return empty;

    // The owner holds a seat without a users[] row of their own, so the ACL arm is never empty.
    const aclIds = new Set<string>([
      String(org.userId),
      ...((org.users ?? []) as IUserShare[]).filter(orgAclRowConfersMembership).map(u => String(u.userId)),
    ]);
    // Feedback.userId is a string, so both arms normalize to strings before they meet.
    const stampIds = new Set<string>(pointedAtOrg.map(u => String(u._id)));

    return {
      userIds: [...new Set<string>([...aclIds, ...stampIds])],
      aclOnly: [...aclIds].filter(id => !stampIds.has(id)),
      stampOnly: [...stampIds].filter(id => !aclIds.has(id)),
    };
  }

  async findIdsWithAdminRights(userId: string): Promise<string[]> {
    return this.findIdsAdministeredBy(userId, 'manageContent');
  }

  /**
   * Atomically drop a member from `users`, `userDetails` and every role list in one pipeline update, so a concurrent add
   * or credit `$inc` on another member survives. A pipeline rather than `$pull` because `$pull` rejects the whole
   * update when a field is stored as `null`; `$ifNull` heals that like the old whole-doc write did.
   * Ids compare via `$toString` (pipelines skip Mongoose casting) so a legacy ObjectId entry still
   * matches. Idempotent (safe under a withTransaction retry).
   */
  async removeMember(organizationId: string, userId: string, options: { block?: boolean } = {}): Promise<void> {
    const without = (field: string, idPath: string) => ({
      $filter: {
        input: { $ifNull: [`$${field}`, []] },
        cond: { $ne: [{ $toString: idPath }, userId] },
      },
    });
    await this.organizationModel.updateOne(
      { _id: organizationId },
      [
        {
          $set: {
            users: without('users', '$$this.userId'),
            userDetails: without('userDetails', '$$this.id'),
            ...Object.fromEntries(ORG_ROLE_LISTS.map(([, field]) => [field, without(field, '$$this')])),
            customRoles: customRolesWithHolder(userId, null),
            publisherUserIds: without('publisherUserIds', '$$this'),
            ...(options.block && {
              removedUserIds: { $setUnion: [{ $ifNull: ['$removedUserIds', []] }, [userId]] },
            }),
          },
        },
      ],
      { updatePipeline: true }
    );
  }

  async clearRemovedMember(organizationId: string, userId: string): Promise<void> {
    await this.organizationModel.updateOne(
      { _id: organizationId },
      { $pull: { removedUserIds: userId } },
      { runValidators: true }
    );
  }

  /**
   * Give one member one role, a built-in or a custom role's id: drop them from every role list, then add
   * them to the list the role is stored in, in a single pipeline update, so the lists stay disjoint and two
   * concurrent edits of different members both survive. Pipelines for the same reasons as `removeMember`: a stored `null`
   * breaks `$addToSet`/`$pull`, and ids compare via `$toString` so a legacy ObjectId entry still matches.
   * For any role above Member the filter re-checks that the member's row confers membership
   * (MEMBER_PERMISSIONS, as `orgMembershipFilter`), so a row downgraded after the caller's read refuses
   * the appointment; a custom role must still exist. Returns false when nothing matched.
   */
  async setMemberRole(organizationId: string, userId: string, role: OrgRoleRef): Promise<boolean> {
    const listWithRole = (field: string, holds: boolean) => {
      const without = {
        $filter: { input: { $ifNull: [`$${field}`, []] }, cond: { $ne: [{ $toString: '$$this' }, userId] } },
      };
      return holds ? { $concatArrays: [without, [userId]] } : without;
    };
    const customRoleId = isAssignableBuiltInOrgRole(role) ? null : role;
    const filter = {
      _id: organizationId,
      ...(role !== 'member' && { users: { $elemMatch: { userId, permissions: { $in: MEMBER_PERMISSIONS } } } }),
      ...(customRoleId !== null && { 'customRoles.id': customRoleId }),
    };
    const result = await this.organizationModel.updateOne(
      filter,
      [
        {
          $set: {
            ...Object.fromEntries(
              ORG_ROLE_LISTS.map(([listed, field]) => [field, listWithRole(field, role === listed)])
            ),
            customRoles: customRolesWithHolder(userId, customRoleId),
          },
        },
      ],
      { updatePipeline: true }
    );
    return result.matchedCount > 0;
  }

  async addCustomRole(organizationId: string, role: OrgCustomRole): Promise<boolean> {
    const result = await this.organizationModel.updateOne(
      { _id: organizationId, [`customRoles.${ORG_CUSTOM_ROLE_LIMIT - 1}`]: { $exists: false } },
      { $push: { customRoles: role } },
      { runValidators: true }
    );
    return result.matchedCount > 0;
  }

  async updateCustomRole(
    organizationId: string,
    { id, name, description, permissions }: Pick<OrgCustomRole, 'id' | 'name' | 'description' | 'permissions'>
  ): Promise<boolean> {
    const result = await this.organizationModel.updateOne(
      { _id: organizationId, 'customRoles.id': id },
      {
        $set: {
          'customRoles.$.name': name,
          'customRoles.$.description': description,
          'customRoles.$.permissions': permissions,
        },
      },
      { runValidators: true }
    );
    return result.matchedCount > 0;
  }

  /**
   * The holder check is part of the filter, so a role given to someone after the caller's read survives.
   * It ignores an id with no `users[]` row, as the role resolution does.
   */
  async deleteCustomRole(organizationId: string, roleId: string): Promise<boolean> {
    const asStrings = (input: unknown, path: string) => ({
      $map: { input: { $ifNull: [input, []] }, in: { $toString: path } },
    });
    const listedIds = {
      $reduce: {
        input: {
          $filter: { input: { $ifNull: ['$customRoles', []] }, cond: { $eq: ['$$this.id', { $literal: roleId }] } },
        },
        initialValue: [],
        in: { $concatArrays: ['$$value', { $ifNull: ['$$this.memberUserIds', []] }] },
      },
    };
    const result = await this.organizationModel.updateOne(
      {
        _id: organizationId,
        'customRoles.id': roleId,
        $expr: {
          $eq: [
            { $size: { $setIntersection: [asStrings(listedIds, '$$this'), asStrings('$users', '$$this.userId')] } },
            0,
          ],
        },
      },
      { $pull: { customRoles: { id: roleId } } },
      { runValidators: true }
    );
    return result.matchedCount > 0;
  }

  /**
   * Seed a zero-usage `userDetails` row for a member if one is not already present. Safe to call on
   * every membership grant and as a self-heal before a spend: the `userDetails.id != member.id`
   * guard means a member who already has a row matches no document and the `$push` is skipped.
   * Not fully atomic - two concurrent calls for the same brand-new member can both pass the `$ne`
   * guard and push, leaving a duplicate row (the positional `$inc` then tracks only the first). The
   * window is a single member's first-ever spend and the downside is undercounting, not overcharge,
   * so it is accepted rather than guarded with a unique index (same tradeoff as `addMember`'s `$ne`).
   *
   * WHY THIS EXISTS: `updateUserDetails` increments via the positional `$` operator, which can only
   * update an element that already exists - it cannot create the row it positions on. A member with
   * no row therefore tracks no usage and is invisible to `maxCreditsPerMember` (reads `usedCredits`
   * as 0 forever). Every path that adds a member (`create`, `addMember`, `applyPartnerRuleMembership`)
   * must seed the row so `users[]` and `userDetails[]` stay in sync at the grant point
   * (schema comment above).
   */
  async ensureUserDetails(organizationId: string, member: { id: string; email: string; name: string }): Promise<void> {
    await this.organizationModel.updateOne(
      { _id: organizationId, 'userDetails.id': { $ne: member.id } },
      {
        $push: {
          userDetails: {
            id: member.id,
            email: member.email,
            name: member.name,
            usedCredits: 0,
            lastCreditUsedAt: null,
          },
        },
      }
    );
  }

  /** Sets the account segment, or unsets the field for `null` (absent reads as customer). */
  async setAccountSegment(organizationId: string, accountSegment: AccountSegment | null): Promise<void> {
    await this.organizationModel.updateOne(
      { _id: organizationId },
      accountSegment ? { $set: { accountSegment } } : { $unset: { accountSegment: 1 } }
    );
  }

  /**
   * Writes the official-publishing state and feed address together. A duplicate address rejects with
   * Mongo code 11000 (organization_slug_unique); the caller maps that to a conflict.
   */
  async setOfficialPublishing(
    organizationId: string,
    state: { enabled: boolean; slug: string; verifiedAt: Date | null }
  ): Promise<void> {
    await this.organizationModel.updateOne(
      { _id: organizationId },
      { $set: { slug: state.slug, officialPublishing: { enabled: state.enabled, verifiedAt: state.verifiedAt } } },
      { runValidators: true }
    );
  }

  /**
   * Set one member's monthly credit budget override; false when they have no `userDetails` row or
   * are no longer a member. The membership arm (owner or a `users[]` row - the same tiers
   * as the services `isCurrentOrgMember`) stops a removal racing the caller's membership check from
   * having a limit written onto the departed member's row.
   */
  async setMemberMaxCredits(organizationId: string, userId: string, maxCredits: number | null): Promise<boolean> {
    const result = await this.organizationModel.updateOne(
      {
        _id: organizationId,
        'userDetails.id': userId,
        $or: [{ userId }, { 'users.userId': userId }],
      },
      { $set: { 'userDetails.$.maxCredits': maxCredits } }
    );
    return result.matchedCount > 0;
  }

  /**
   * Stamps `updatedAt` on a live org and resolves false when it is soft-deleted or missing. Run inside
   * a transaction, the write conflicts with a concurrent org delete (which writes `deletedAt`), so the
   * two serialize: whichever commits second retries and sees the other's outcome.
   */
  async touchIfLive(organizationId: string): Promise<boolean> {
    const result = await this.organizationModel.updateOne(
      { _id: organizationId, deletedAt: null },
      { $set: { updatedAt: new Date() } },
      { timestamps: false }
    );
    return result.matchedCount > 0;
  }

  /**
   * Record spend against a member's monthly budget within an organization.
   *
   * The per-member cap is a UTC calendar-month budget: a row whose `periodStart` is missing or
   * earlier than the current month is stale, so this write resets its `usedCredits` to the new
   * delta and stamps `periodStart` in the same atomic pipeline update - concurrent settlements
   * cannot lose a reset or an increment. The read side (`getPeriodUsedCredits`) shares the same
   * boundary via `getMemberCreditPeriodStart`.
   *
   * The caller must ensure a `userDetails` row exists first (see `ensureUserDetails`): this updates
   * an existing element and cannot create one, so a missing row makes this a no-op (logged below).
   *
   * @param organizationId - The ID of the organization
   * @param userId - The ID of the user within the organization
   * @param updates - creditsDelta is added to the current period's usage; lastCreditUsedAt is set
   */
  async updateUserDetails(
    organizationId: string,
    userId: string,
    updates: { creditsDelta?: number; lastCreditUsedAt?: Date },
    now: Date = new Date()
  ): Promise<void> {
    if (updates.creditsDelta === undefined && updates.lastCreditUsedAt === undefined) return;

    const periodStart = getMemberCreditPeriodStart(now);
    const isCurrentPeriod = { $gte: [{ $ifNull: ['$$this.periodStart', new Date(0)] }, periodStart] };
    const currentUsage = { $cond: [isCurrentPeriod, { $ifNull: ['$$this.usedCredits', 0] }, 0] };
    const changes: Record<string, unknown> = {
      usedCredits: { $add: [currentUsage, updates.creditsDelta ?? 0] },
      periodStart: { $cond: [isCurrentPeriod, '$$this.periodStart', periodStart] },
    };
    if (updates.lastCreditUsedAt !== undefined) {
      changes.lastCreditUsedAt = updates.lastCreditUsedAt;
    }

    // Pipelines skip Mongoose casting, so ids compare via `$toString` (as in `removeMember`).
    const result = await this.organizationModel.updateOne(
      { _id: organizationId, 'userDetails.id': userId },
      [
        {
          $set: {
            userDetails: {
              $map: {
                input: '$userDetails',
                in: {
                  $cond: [
                    { $eq: [{ $toString: '$$this.id' }, userId] },
                    { $mergeObjects: ['$$this', changes] },
                    '$$this',
                  ],
                },
              },
            },
          },
        },
      ],
      { updatePipeline: true }
    );

    if (result.matchedCount === 0) {
      Logger.warn(
        'updateUserDetails: No userDetails entry found; credits were deducted from the org but usage was not tracked for this user',
        { userId, organizationId }
      );
    }
  }
}

export const organizationRepository = new OrganizationRepository(Organization, {
  shareable: new ShareableDocumentRepository(Organization),
});
export default Organization;
