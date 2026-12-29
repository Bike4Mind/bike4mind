import type { AuditChange, AuditEntry } from '@bike4mind/common';
import { undoAdminReason } from '../../../shared/adminReason';
import type { AdminUserProfile } from '../userProfileModel';

/**
 * Plain-language wording for admin audit entries about one user, for the Activity and Admin log tabs.
 * Stored summaries are terse ("updated isBanned"), so the profile words the common actions itself.
 */

const ACTION_SENTENCES: Readonly<Record<string, string>> = {
  'user.mfa.reset': 'Reset two-factor authentication',
  'user.deletion.scheduled': 'Scheduled account deletion',
  'user.deletion.cancelled': 'Cancelled scheduled deletion',
  'user.impersonation.started': 'Started signing in as this user',
  'user.impersonation.ended': 'Stopped signing in as this user',
  'user.sessions.revoked': 'Signed this user out everywhere',
  'user.session.revoked': 'Signed out one session',
  'user.email.verified': 'Marked email verified',
  'user.email.unverified': 'Marked email unverified',
  'user.email.verification_resent': 'Resent the verification email',
  'user.email_preferences.reset': 'Reset email preferences',
  'user.email_preferences.restored': 'Restored email preferences',
  'user.subscription.granted': 'Granted a subscription',
  'user.subscription.removed': 'Removed the subscription',
  'user.subscriptions.canceled': 'Canceled the Stripe subscriptions',
  'billing.comp.changed': 'Changed a comp',
  'billing.subscription.synced': 'Synced a subscription from Stripe',
  'billing.subscription.cancel_scheduled': 'Scheduled cancellation at period end',
  'billing.subscription.resumed': 'Resumed the subscription',
  'user.api_key.generated': 'Generated an API key',
  'user.api_key.rate_limit_updated': 'Changed API key rate limits',
  'user.api_key.rate_limit_reset': 'Reset API key rate limits',
  'user.api_key.moderation_exception_updated': 'Changed an API key moderation exception',
  'user.api_key_trust.approved': 'Approved API key trust',
  'user.api_key_trust.revoked': 'Revoked API key trust',
  'user.new_account_spend_cap.lifted': 'Lifted the new-account spend cap',
  'user.new_account_spend_cap.restored': 'Restored the new-account spend cap',
  'user.file_embedding_window.reset': 'Reset the file indexing window',
  'user.internal.marked': 'Marked as an internal account',
  'user.internal.unmarked': 'Stopped marking as an internal account',
  'user.segment.changed': 'Changed the account segment',
  'user.role.admin_granted': 'Granted the Super Admin role',
  'user.role.admin_revoked': 'Revoked the Super Admin role',
  'user.storage.recalculated': 'Recalculated storage',
  'user.created': 'Created the account',
  'user.persona.created': 'Created the test persona',
  'user.persona.deleted': 'Deleted the test persona',
  'user.persona.expired': 'Disabled the expired test persona',
  'user.credits.grant_blocked': 'Blocked signup credit grants and rewards',
  'user.credits.grant_unblocked': 'Resumed signup credit grants and rewards',
};

const FIELD_LABELS: Readonly<Record<string, string>> = {
  isBanned: 'Suspended',
  isModerated: 'Restricted',
  tags: 'Tags',
  adminPermissions: 'Admin permissions',
  emailVerified: 'Email verified',
  currentCredits: 'Credits',
  isAdmin: 'Super Admin',
  isInternal: 'Internal account',
  accountSegment: 'Account segment',
  moderationStatus: 'Moderation status',
  name: 'Name',
  email: 'Email',
  username: 'Username',
  level: 'Level',
  role: 'Organization role',
};

const humanizeField = (field: string): string => {
  const words = field
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_.]/g, ' ')
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

export const fieldLabel = (field: string): string => FIELD_LABELS[field] ?? humanizeField(field);

const asStrings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

const formatNumber = (value: number) => value.toLocaleString('en-US');

/** A stored before/after value as text; an empty value reads as a dash, never as blank. */
export const formatAuditValue = (value: unknown): string => {
  if (value === null || value === undefined || value === '') return '-';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'number') return formatNumber(value);
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.length === 0 ? 'None' : value.map(formatAuditValue).join(', ');
  return JSON.stringify(value);
};

const listSentence = (label: string, before: unknown, after: unknown): string => {
  const previous = asStrings(before);
  const next = asStrings(after);
  const added = next.filter(tag => !previous.includes(tag));
  const removed = previous.filter(tag => !next.includes(tag));
  const parts = [
    added.length > 0 && `added ${added.join(', ')}`,
    removed.length > 0 && `removed ${removed.join(', ')}`,
  ].filter(Boolean);
  return parts.length > 0 ? `${label}: ${parts.join('; ')}` : `Changed ${label.toLowerCase()}`;
};

const changeSentence = ({ field, before, after }: AuditChange): string => {
  switch (field) {
    case 'isBanned':
      return after ? 'Suspended account' : 'Reinstated account';
    case 'isModerated':
      return after ? 'Restricted account' : 'Lifted restriction';
    case 'emailVerified':
      return after ? 'Marked email verified' : 'Marked email unverified';
    case 'tags':
    case 'adminPermissions':
      return listSentence(fieldLabel(field), before, after);
    case 'pendingEmail':
      return `Requested an email change to ${formatAuditValue(after)}`;
    case 'currentCredits': {
      if (typeof before !== 'number' || typeof after !== 'number') return 'Adjusted credits';
      const delta = after - before;
      const sign = delta > 0 ? '+' : delta < 0 ? '-' : '';
      return `Credits ${sign}${formatNumber(Math.abs(delta))} (${formatNumber(before)} to ${formatNumber(after)})`;
    }
    default:
      return `Changed ${fieldLabel(field).toLowerCase()}`;
  }
};

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

// The org membership entries target the user and carry the org's name in their details.
const orgMembershipSentence = (entry: AuditEntry): string | null => {
  const name = entry.details?.organizationName;
  const org = typeof name === 'string' && name ? name : 'an organization';
  switch (entry.action) {
    case 'org.member.added':
      return `Added to ${org}`;
    case 'org.member.removed':
      return `Removed from ${org}`;
    case 'user.home_org.cleared':
      return `Cleared ${org} as home org`;
    case 'org.member.content_reassigned':
      return `Transferred content in ${org}`;
    // Two writers: the admin console targets the user; the team's own role route targets the organization
    // (the member is in details.memberUserId). Both carry the new role in changes.
    case 'org.member.role_changed': {
      const after = entry.changes?.find(change => change.field === 'role')?.after;
      if (after === 'coOwner') return `Made a co-owner of ${org}`;
      if (after === 'manager') return `Made a manager of ${org}`;
      if (after === 'billingManager') return `Made a billing manager of ${org}`;
      if (after === 'member') return `Made a member of ${org}`;
      return typeof after === 'string' && after ? `Gave them the ${after} role in ${org}` : `Changed role in ${org}`;
    }
    default:
      return null;
  }
};

const gearClaimResetSentence = ({ details }: AuditEntry): string => {
  const reward = details?.kind === 'promotion' ? 'campaign bonus' : 'gear reward';
  const item = typeof details?.key === 'string' && details.key ? ` ${details.key}` : '';
  const taken = details?.creditsTakenBack;
  const outcome =
    typeof taken === 'number' && taken > 0 ? `took back ${formatNumber(taken)} credits` : 'no credits taken back';
  const expired = details?.creditsExpired;
  const cancelled = details?.creditsCancelled;
  const extra =
    typeof expired === 'number' && expired > 0
      ? `, ${formatNumber(expired)} already expired`
      : typeof cancelled === 'number' && cancelled > 0
        ? `, ${formatNumber(cancelled)} queued credits cancelled`
        : '';
  const noLot = details?.creditLotMissing === true ? ', no credit lot found to check for expired credits' : '';
  return `Reset the ${reward} claim${item}: ${outcome}${extra}${noLot}`;
};

/** One line naming what the admin did, e.g. "Suspended account" or "Credits +2,000 (5,410 to 7,410)". */
export const describeAuditEntry = (entry: AuditEntry): string => {
  if (entry.action.endsWith('.denied')) return `Blocked: ${entry.summary}`;
  const membership = orgMembershipSentence(entry);
  if (membership) return membership;
  if (entry.action === 'user.gear_claim.reset') return gearClaimResetSentence(entry);
  const known = ACTION_SENTENCES[entry.action];
  if (known) return known;
  if (entry.changes && entry.changes.length > 0) return entry.changes.map(changeSentence).join('; ');
  return capitalize(entry.summary);
};

// Undo replays `before` through the same audited update the profile's dialogs use. Only fields whose
// previous value can be written back as-is qualify; credits, roles and deletions have their own flows.
const UNDOABLE_FIELDS: ReadonlySet<string> = new Set(['isBanned', 'isModerated', 'tags']);
// The update route requires `statusChangeReason` whenever one of these flips, undo included.
const STATUS_FIELDS: ReadonlySet<string> = new Set(['isBanned', 'isModerated']);
// Older suspensions and restrictions were recorded as user.profile.updated, so both shapes undo.
const UNDOABLE_ACTIONS: ReadonlySet<string> = new Set([
  'user.profile.updated',
  'user.suspended',
  'user.reinstated',
  'user.restricted',
  'user.restriction_lifted',
]);

const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const currentValue = (user: AdminUserProfile, field: string): unknown => {
  switch (field) {
    case 'isBanned':
      return Boolean(user.isBanned);
    case 'isModerated':
      return Boolean(user.isModerated);
    case 'tags':
      return user.tags ?? [];
    default:
      return undefined;
  }
};

export type AuditUndo = { patch: Record<string, unknown>; redo: Record<string, unknown> };

/**
 * The update that reverses `entry`, or null when that is no longer safe: the action is not a plain
 * field change, a later loaded entry changed the same field, or the account no longer holds the value
 * this entry wrote. `newerEntries` are the entries listed above it (newest first).
 */
export const auditUndo = (
  entry: AuditEntry,
  newerEntries: readonly AuditEntry[],
  user: AdminUserProfile
): AuditUndo | null => {
  const changes = entry.changes ?? [];
  if (!UNDOABLE_ACTIONS.has(entry.action) || changes.length === 0) return null;
  if (!changes.every(change => UNDOABLE_FIELDS.has(change.field))) return null;
  const touched = new Set(changes.map(change => change.field));
  const supersededBy = newerEntries.some(newer => newer.changes?.some(change => touched.has(change.field)));
  if (supersededBy) return null;
  if (!changes.every(change => sameValue(currentValue(user, change.field), change.after))) return null;
  // A status entry from before reasons were stored has none, and inventing one would put words no
  // admin wrote into a strict audit record; the profile's reason dialogs still reverse it.
  const touchesStatus = changes.some(change => STATUS_FIELDS.has(change.field));
  const reason = entry.reason?.trim();
  if (touchesStatus && !reason) return null;
  return {
    patch: {
      ...Object.fromEntries(changes.map(change => [change.field, change.before ?? defaultFor(change.field)])),
      ...(touchesStatus && reason && { statusChangeReason: undoAdminReason(reason) }),
      // Undoing a suspend entry removes the detection grades that suspend recorded (see SuspendDialog).
      ...(changes.some(change => change.field === 'isBanned' && change.after === true) && { undoSuspension: true }),
    },
    redo: {
      ...Object.fromEntries(changes.map(change => [change.field, change.after])),
      ...(touchesStatus && reason && { statusChangeReason: reason }),
    },
  };
};

const defaultFor = (field: string): unknown => (field === 'tags' ? [] : false);
