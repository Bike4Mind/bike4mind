import type { IEmailPreferences, ResubscribeLink } from '../types/entities/EmailTypes';

/**
 * Whether an email link may undo the latest unsubscribe: no unsubscribedAt, or it predates the
 * link's email, or this same link made it. Mirrors linkMayResubscribe in
 * packages/database/src/models/infra/email/EmailPreferencesModel.ts (must stay in sync). The
 * conditional write there stays the authority; this only shapes the unsubscribe page.
 */
export const canLinkResubscribe = (
  prefs: Pick<IEmailPreferences, 'unsubscribedAt' | 'unsubscribedViaAttemptId'> | null | undefined,
  link: ResubscribeLink
): boolean =>
  !prefs?.unsubscribedAt ||
  prefs.unsubscribedAt.getTime() < link.sentAt.getTime() ||
  prefs.unsubscribedViaAttemptId === link.attemptId;
