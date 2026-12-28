import type { UserModerationStatus } from '@bike4mind/common';
import { Types } from 'mongoose';
import { User } from './UserModel';

/**
 * The raw per-account facts the Detections case brief reads (packages/server-utils/src/security/
 * detectionCaseBrief/loadCaseBriefs.ts), in one read for every listed account. Includes the profile
 * name and sign-in device parts, which the brief compares server-side and never sends to the page.
 */
export type CaseBriefAccountRow = {
  userId: string;
  email: string | null;
  username: string | null;
  name: string | null;
  createdAt: Date | null;
  signupIp: string | null;
  signupAsn: number | null;
  /** True for a datacenter or WAF-labelled anonymous signup network; null when neither is recorded. */
  hostingNetwork: boolean | null;
  /** signupCredits + unlockCredits; null without a signup grant record. */
  grantCredits: number | null;
  /** Set while the account is suspended; `category` is null when the suspension recorded none. */
  suspension: { category: string | null } | null;
  /** The block states other than a suspension by an admin; accountBlockReasons decides on them. */
  disputePending: boolean;
  moderation: { status: UserModerationStatus } | null;
  devices: { screenResolution: string | null; devicePixelRatio: number | null; userAgent: string | null }[];
};

const MAX_TIME_MS = 20_000;

type LeanCaseBriefUser = {
  _id: Types.ObjectId;
  email?: string | null;
  username?: string | null;
  name?: string | null;
  createdAt?: Date | null;
  signupMeta?: {
    ip?: string | null;
    asn?: number | null;
    isDatacenter?: boolean | null;
    wafAnonIp?: boolean | null;
  } | null;
  isBanned?: boolean | null;
  suspensionReasonCategory?: string | null;
  disputePending?: boolean | null;
  moderation?: { status?: UserModerationStatus | null } | null;
  signupGrant?: { signupCredits?: number | null; unlockCredits?: number | null } | null;
  loginRecords?: { screenResolution?: string | null; devicePixelRatio?: number | null; userAgent?: string | null }[];
};

const PROJECTION = {
  email: 1,
  username: 1,
  name: 1,
  createdAt: 1,
  isBanned: 1,
  suspensionReasonCategory: 1,
  disputePending: 1,
  'moderation.status': 1,
  'signupMeta.ip': 1,
  'signupMeta.asn': 1,
  'signupMeta.isDatacenter': 1,
  'signupMeta.wafAnonIp': 1,
  'signupGrant.signupCredits': 1,
  'signupGrant.unlockCredits': 1,
  'loginRecords.screenResolution': 1,
  'loginRecords.devicePixelRatio': 1,
  'loginRecords.userAgent': 1,
} as const;

function hostingOf(meta: LeanCaseBriefUser['signupMeta']): boolean | null {
  if (meta?.isDatacenter === true || meta?.wafAnonIp === true) return true;
  if (meta?.isDatacenter === false) return false;
  return null;
}

function grantOf(grant: LeanCaseBriefUser['signupGrant']): number | null {
  if (!grant) return null;
  return (grant.signupCredits ?? 0) + (grant.unlockCredits ?? 0);
}

function toRow(user: LeanCaseBriefUser): CaseBriefAccountRow {
  const asn = user.signupMeta?.asn;
  return {
    userId: user._id.toString(),
    email: user.email ?? null,
    username: user.username ?? null,
    name: user.name ?? null,
    createdAt: user.createdAt ?? null,
    signupIp: user.signupMeta?.ip ?? null,
    signupAsn: typeof asn === 'number' && asn > 0 ? asn : null,
    hostingNetwork: hostingOf(user.signupMeta),
    grantCredits: grantOf(user.signupGrant),
    suspension: user.isBanned ? { category: user.suspensionReasonCategory ?? null } : null,
    disputePending: user.disputePending ?? false,
    moderation: user.moderation?.status ? { status: user.moderation.status } : null,
    devices: (user.loginRecords ?? []).map(record => ({
      screenResolution: record.screenResolution ?? null,
      devicePixelRatio: record.devicePixelRatio ?? null,
      userAgent: record.userAgent ?? null,
    })),
  };
}

/** The given accounts, deleted ones included; ids that are not users are absent. */
export async function loadCaseBriefAccounts(userIds: readonly string[]): Promise<CaseBriefAccountRow[]> {
  const validIds = [...new Set(userIds)].filter(id => Types.ObjectId.isValid(id));
  if (validIds.length === 0) return [];
  const users = await User.find({ _id: { $in: validIds } }, PROJECTION)
    .maxTimeMS(MAX_TIME_MS)
    .lean<LeanCaseBriefUser[]>()
    .exec();
  return users.map(toRow);
}
