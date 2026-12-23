import {
  LIKELY_ABUSE_BRIEF_REASON_PREFIX,
  isAbuseSuspensionCategory,
  isAbuseSuspensionReason,
} from '@bike4mind/common';
import type { LatestUserAuditEntry } from '@bike4mind/database/models/infra/admin/AdminAuditLogModel';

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
