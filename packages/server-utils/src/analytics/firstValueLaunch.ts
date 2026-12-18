/**
 * When the funnel started stamping `user.firstValueAt` (apps/client/server/analytics/funnel.ts).
 * Accounts created before it never get one: there is no backfill, so the first_value event and the
 * referral rewards that read the field only ever see a real first answer. Anything that needs "got
 * a completed answer" for an older account must read chat history instead (see the
 * `logged_in_users` audience in ../email/emailRecipients.ts).
 */
export const FIRST_VALUE_LAUNCH_AT = new Date('2026-10-11T00:00:00Z');

/** Whether an account predates FIRST_VALUE_LAUNCH_AT. A missing or unparseable createdAt counts as older. */
export function predatesFirstValueLaunch(createdAt: Date | string | null | undefined): boolean {
  const ms = createdAt ? new Date(createdAt).getTime() : NaN;
  return !Number.isFinite(ms) || ms < FIRST_VALUE_LAUNCH_AT.getTime();
}
