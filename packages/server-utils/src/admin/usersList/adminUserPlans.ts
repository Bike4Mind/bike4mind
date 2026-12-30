import {
  ORG_MEMBERSHIP_ACL_PERMISSIONS,
  UnprocessableEntityError,
  orgAclRowConfersMembership,
} from '@bike4mind/common';
import { Organization } from '@bike4mind/database';
import { countsTowardMrr } from '../../app/utils/adminSubscriptionsFilter';
import type { AdminUserPlan } from '../../app/utils/adminUsersFilter';
import {
  SubscriptionOwnerType,
  SubscriptionSource,
  TERMINAL_SUBSCRIPTION_STATUSES,
} from '../../lib/subscriptions/types';
import { Subscription } from '../../models/Subscription';
import { viewConditions } from '../subscriptionsList/subscriptionViewConditions';
import { OBJECT_ID } from './adminUsersQuery';

/**
 * The users list's Plan: Paid when a Stripe row Revenue counts (active or past due) reaches the user,
 * Comped when only a live admin grant does, else Free. Same rows as the Subscriptions page's Paying and
 * Comped views (subscriptionViewConditions.ts). An org row reaches its plan holders as entitlements
 * resolve them (findPlanHolderOrgIds in OrganizationModel.ts): owner, users[] members,
 * coOwnerUserIds, adminUserIds.
 */

type PlanRow = { ownerType: string; ownerId: string; source?: string | null; status: string };
type PlanOrg = {
  _id: unknown;
  userId?: unknown;
  users?: { userId?: unknown; permissions?: string[] | null }[];
  coOwnerUserIds?: unknown[];
  adminUserIds?: unknown[];
};
export type PlanUserIds = Record<Exclude<AdminUserPlan, 'free'>, string[]>;

// The filter's ids feed an `_id: { $in }` match, so they have to fit one query document. Free is
// `_id: { $nin }` over both lists, which no index serves: that list and its count scan every user.
export const PLAN_USERS_MAX = 50_000;

const ORG_PLAN_FIELDS = 'userId users.userId users.permissions coOwnerUserIds adminUserIds';
const TERMINAL: string[] = [...TERMINAL_SUBSCRIPTION_STATUSES];

function planOfRow(row: PlanRow): Exclude<AdminUserPlan, 'free'> | null {
  if (countsTowardMrr(row)) return 'paid';
  if (row.source === SubscriptionSource.AdminGrant && !TERMINAL.includes(row.status)) return 'comped';
  return null;
}

const planHolders = (org: PlanOrg): string[] => [
  ...(org.userId ? [String(org.userId)] : []),
  ...(org.users ?? []).filter(orgAclRowConfersMembership).map(row => String(row.userId)),
  ...(org.coOwnerUserIds ?? []).map(String),
  ...(org.adminUserIds ?? []).map(String),
];

/** Each reached user's plan; Paid outranks Comped. */
function plansFrom(rows: readonly PlanRow[], orgs: readonly PlanOrg[]): Map<string, Exclude<AdminUserPlan, 'free'>> {
  const holders = new Map(orgs.map(org => [String(org._id), planHolders(org)]));
  const plans = new Map<string, Exclude<AdminUserPlan, 'free'>>();
  for (const row of rows) {
    const plan = planOfRow(row);
    if (!plan) continue;
    const userIds = row.ownerType === SubscriptionOwnerType.User ? [row.ownerId] : (holders.get(row.ownerId) ?? []);
    for (const id of userIds) if (plan === 'paid' || !plans.has(id)) plans.set(id, plan);
  }
  return plans;
}

/**
 * The Plan of one page of users. Indexed and bounded by the page: organizations by the
 * { userId }, { 'users.userId' }, { coOwnerUserIds } and { adminUserIds } indexes, subscriptions by { ownerType, ownerId, status }.
 */
export async function adminUserPlans(userIds: string[], maxTimeMS: number): Promise<Map<string, AdminUserPlan>> {
  if (userIds.length === 0) return new Map();
  const orgs = await Organization.find({
    $or: [
      { userId: { $in: userIds } },
      {
        users: { $elemMatch: { userId: { $in: userIds }, permissions: { $in: [...ORG_MEMBERSHIP_ACL_PERMISSIONS] } } },
      },
      { coOwnerUserIds: { $in: userIds } },
      { adminUserIds: { $in: userIds } },
    ],
  })
    .select(ORG_PLAN_FIELDS)
    .maxTimeMS(maxTimeMS)
    .lean<PlanOrg[]>();
  const orgIds = orgs.map(org => String(org._id));
  const rows = await Subscription.find({
    $or: [
      { ownerType: SubscriptionOwnerType.User, ownerId: { $in: userIds }, status: { $nin: TERMINAL } },
      ...(orgIds.length > 0
        ? [{ ownerType: SubscriptionOwnerType.Organization, ownerId: { $in: orgIds }, status: { $nin: TERMINAL } }]
        : []),
    ],
  })
    .select('ownerType ownerId source status')
    .maxTimeMS(maxTimeMS)
    .lean<PlanRow[]>();
  const plans = plansFrom(rows, orgs);
  return new Map(userIds.map(id => [id, plans.get(id) ?? 'free']));
}

/**
 * Every Paid and every Comped user, for the Plan filter. Reads only live plan rows, by the
 * { source, status, periodEndsAt } index, and their organizations by `_id`; a Free filter excludes both lists.
 */
export async function planUserIds(now: Date, maxTimeMS: number, max = PLAN_USERS_MAX): Promise<PlanUserIds> {
  const tooMany = () =>
    new UnprocessableEntityError(
      `More than ${max.toLocaleString('en-US')} plan subscriptions or plan holders, too many for the Plan filter.`
    );
  const views = viewConditions(now);
  const rows = await Subscription.find({ $or: [views.paying, views.comped] })
    .select('ownerType ownerId source status')
    .limit(max + 1)
    .maxTimeMS(maxTimeMS)
    .lean<PlanRow[]>();
  if (rows.length > max) throw tooMany();
  const orgIds = [
    ...new Set(rows.filter(row => row.ownerType === SubscriptionOwnerType.Organization).map(row => row.ownerId)),
  ].filter(id => OBJECT_ID.test(id));
  const orgs =
    orgIds.length > 0
      ? await Organization.find({ _id: { $in: orgIds } })
          .select(ORG_PLAN_FIELDS)
          .maxTimeMS(maxTimeMS)
          .lean<PlanOrg[]>()
      : [];
  const plans = plansFrom(rows, orgs);
  if (plans.size > max) throw tooMany();
  const ids: PlanUserIds = { paid: [], comped: [] };
  for (const [id, plan] of plans) ids[plan].push(id);
  return ids;
}
