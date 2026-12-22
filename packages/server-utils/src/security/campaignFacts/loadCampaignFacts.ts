import {
  LIKELY_ABUSE_BRIEF_REASON_PREFIX,
  isAbuseSuspensionCategory,
  isAbuseSuspensionReason,
  type AbuseAssessmentCampaignFacts,
} from '@bike4mind/common';
import {
  adminAuditLogRepository,
  loadCaseBriefAccounts,
  signupDomainReviewRepository,
  type CaseBriefAccountRow,
  type LatestUserAuditEntry,
} from '@bike4mind/database';
import type { Logger } from '@bike4mind/observability';
import { userService } from '@bike4mind/services';
import { SUSPEND_ACTIONS } from '../accountStatusAuditActions';
import { isConsumerMailDomain } from '../accountLinkSignals';
import { campaignFacts, type CampaignAccount } from './campaignFacts';

/**
 * Reads what campaignFacts.ts needs, in one hold lookup and one audit lookup however many accounts. A
 * failed lookup withholds its marker (never invents one) and is reported, so a reader can tell
 * "unknown" from "none".
 */

export type CampaignRead = 'domainHolds' | 'suspensionReasons';

export type CampaignReadDeps = {
  /** Which of these registrable domains have a signup hold an admin blocked. An automated block does not count. */
  findAdminBlockedDomains: (domains: string[]) => Promise<ReadonlySet<string>>;
  /** Each user's latest suspension audit entry. */
  latestSuspensions: (userIds: string[]) => Promise<ReadonlyMap<string, LatestUserAuditEntry>>;
};

export const liveCampaignReadDeps: CampaignReadDeps = {
  findAdminBlockedDomains: domains => signupDomainReviewRepository.findAdminBlockedDomains(domains),
  latestSuspensions: userIds => adminAuditLogRepository.latestByUsers(userIds, SUSPEND_ACTIONS),
};

/** Actions that only exist to respond to abuse; a plain suspension needs an abuse reason instead. */
const ABUSE_RESPONSE_ACTIONS: ReadonlySet<string> = new Set(['user.bulk.contained', 'abuse.bulk.ban']);

/**
 * Whether an admin suspended the account for abuse. A suspension the system made does not count: it can
 * rest on the very assessment these facts feed.
 */
export function isAbuseSuspension(category: string | null, latest: LatestUserAuditEntry | undefined): boolean {
  if (isAbuseSuspensionCategory(category)) return true;
  if (!latest || latest.actorKind === 'system') return false;
  if (ABUSE_RESPONSE_ACTIONS.has(latest.action)) return true;
  const reason = latest.reason ?? '';
  return isAbuseSuspensionReason(reason) || reason.startsWith(LIKELY_ABUSE_BRIEF_REASON_PREFIX);
}

type CampaignRow = Pick<CaseBriefAccountRow, 'userId' | 'email' | 'username' | 'suspension'>;

export type CampaignAccounts = {
  accounts: ReadonlyMap<string, CampaignAccount>;
  failed: ReadonlySet<CampaignRead>;
};

/** The registrable domain one person or organization controls; null for public mail and privacy relays. */
function privateMailDomain(email: string | null): string | null {
  const domain = email ? userService.signupDomain(email.trim().toLowerCase()) : null;
  return domain && !isConsumerMailDomain(domain) && !userService.isPrivacyRelayDomain(domain) ? domain : null;
}

export async function readCampaignAccounts(
  rows: readonly CampaignRow[],
  options: {
    /** Count only suspensions made before this, so replaying a graded detection cannot see its own outcome. */
    suspendedBefore?: Date;
    onReadError: (read: CampaignRead, error: unknown) => void;
  },
  deps: CampaignReadDeps = liveCampaignReadDeps
): Promise<CampaignAccounts> {
  const failed = new Set<CampaignRead>();
  const orEmpty =
    <T>(read: CampaignRead, empty: T) =>
    (error: unknown): T => {
      failed.add(read);
      options.onReadError(read, error);
      return empty;
    };
  const domainOf = new Map(rows.map(row => [row.userId, privateMailDomain(row.email)]));
  const domains = [...new Set([...domainOf.values()].flatMap(domain => domain ?? []))];
  const suspendedIds = rows.filter(row => row.suspension).map(row => row.userId);
  const [held, latest] = await Promise.all([
    domains.length > 0
      ? deps.findAdminBlockedDomains(domains).catch(orEmpty<ReadonlySet<string>>('domainHolds', new Set()))
      : new Set<string>(),
    suspendedIds.length > 0
      ? deps
          .latestSuspensions(suspendedIds)
          .catch(orEmpty<ReadonlyMap<string, LatestUserAuditEntry>>('suspensionReasons', new Map()))
      : new Map<string, LatestUserAuditEntry>(),
  ]);

  const suspendedForAbuse = ({ userId, suspension }: CampaignRow): boolean => {
    if (!suspension) return false;
    const entry = latest.get(userId);
    if (options.suspendedBefore && !(entry && entry.occurredAt < options.suspendedBefore)) return false;
    return isAbuseSuspension(suspension.category, entry);
  };
  const accounts = new Map(
    rows.map(row => {
      const mailDomain = domainOf.get(row.userId) ?? null;
      const account: CampaignAccount = {
        userId: row.userId,
        username: row.username,
        mailDomain,
        throwawayDomain: mailDomain !== null && (held.has(mailDomain) || userService.isDisposableEmail(row.email!)),
        suspendedForAbuse: suspendedForAbuse(row),
      };
      return [row.userId, account] as const;
    })
  );
  return { accounts, failed };
}

/** The facts as counts for the advisory assessment, over every given account. */
export async function loadCampaignFactCounts(
  userIds: readonly string[],
  options: { suspendedBefore?: Date; logger?: Logger } = {},
  deps: CampaignReadDeps & { loadAccounts: (ids: readonly string[]) => Promise<CampaignRow[]> } = {
    ...liveCampaignReadDeps,
    loadAccounts: loadCaseBriefAccounts,
  }
): Promise<AbuseAssessmentCampaignFacts> {
  const { accounts, failed } = await readCampaignAccounts(
    await deps.loadAccounts(userIds),
    {
      suspendedBefore: options.suspendedBefore,
      onReadError: (read, error) =>
        options.logger?.warn('Abuse assessment campaign fact could not be read; sent as unknown', {
          read,
          errorName: error instanceof Error ? error.name : typeof error,
        }),
    },
    deps
  );
  const facts = campaignFacts([...accounts.values()]);
  return {
    accounts: new Set(userIds).size,
    sameUsernamePatternAccounts: facts.usernamePattern.size,
    sameThrowawayDomainAccounts: failed.has('domainHolds') ? null : (facts.throwawayDomains[0]?.userIds.size ?? 0),
    sameNonPublicDomainAccounts: facts.nonPublicDomains[0]?.userIds.size ?? 0,
    suspendedForAbuseAccounts: failed.has('suspensionReasons') ? null : facts.suspendedForAbuse.size,
  };
}
