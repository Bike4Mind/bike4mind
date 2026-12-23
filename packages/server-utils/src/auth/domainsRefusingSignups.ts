import { adminAuditLogRepository } from '@bike4mind/database/models/infra/admin/AdminAuditLogModel';
import { signupDomainReviewRepository } from '@bike4mind/database/models/auth/SignupProtectionModel';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { isAbuseSuspension } from '../security/abuseSuspension';
import { SUSPEND_ACTIONS } from '../security/accountStatusAuditActions';

/**
 * Accounts on the domain that must be suspended for abuse before a hold no admin confirmed refuses
 * signups. Automated holds come partly from aggregate disposable lists, which carry some real mail providers.
 */
export const MIN_ABUSE_SUSPENSIONS_TO_REFUSE = 3;

const SUSPENDED_SCAN_LIMIT = 200;

async function hasEnoughAbuseSuspensions(domain: string): Promise<boolean> {
  const suspended = await userRepository.findSuspendedOnEmailDomain(domain, SUSPENDED_SCAN_LIMIT);
  if (suspended.length < MIN_ABUSE_SUSPENSIONS_TO_REFUSE) return false;
  const latest = await adminAuditLogRepository.latestByUsers(
    suspended.map(({ userId }) => userId),
    SUSPEND_ACTIONS
  );
  const forAbuse = suspended.filter(({ userId, category }) => isAbuseSuspension(category, latest.get(userId)));
  return forAbuse.length >= MIN_ABUSE_SUSPENSIONS_TO_REFUSE;
}

/**
 * Which of these registrable domains have a hold that refuses new signups: one an admin confirmed, or one
 * confirmed automatically with enough accounts suspended for abuse. Read live, so a release lifts it at once.
 */
export async function findDomainsRefusingSignups(domains: string[]): Promise<ReadonlySet<string>> {
  const [adminBlocked, autoBlocked] = await Promise.all([
    signupDomainReviewRepository.findAdminBlockedDomains(domains),
    signupDomainReviewRepository.findAutoBlockedDomains(domains),
  ]);
  const checked = await Promise.all(
    [...autoBlocked].map(async domain => ((await hasEnoughAbuseSuspensions(domain)) ? [domain] : []))
  );
  return new Set([...adminBlocked, ...checked.flat()]);
}
