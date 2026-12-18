/** A user's permission to send delegated invites that carry one grant package, up to a pending cap. */
export interface IPackageInviterAssignment {
  userId: string;
  grantPackageId: string;
  /** Most delegated invites the user may have open for the package at once. */
  pendingCap: number;
  /** Addresses the user may submit per UTC day, whatever their outcome. */
  addressBudget: number;
  /** UTC day (YYYY-MM-DD) that `addressesToday` counts. */
  addressesDay?: string | null;
  addressesToday?: number;
  grantedBy: string;
  /** Set once an admin revokes the assignment; invites already sent stay redeemable. */
  revokedAt?: Date | null;
}

export interface IPackageInviterAssignmentDocument extends IPackageInviterAssignment {
  id: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export const DEFAULT_INVITER_ADDRESS_BUDGET = 50;
export const MAX_DELEGATED_USER_SEND = 20;
export const MAX_DELEGATED_ADMIN_SEND = 500;
export const DELEGATED_INVITE_TTL_DAYS = 30;

export const DELEGATED_SEND_OUTCOMES = [
  'sent',
  'resent',
  'has_account',
  'pending_elsewhere',
  'cap_reached',
  'package_full',
  'rate_limited',
] as const;
export type DelegatedSendOutcome = (typeof DELEGATED_SEND_OUTCOMES)[number];

export type DelegatedSendResult = { email: string; outcome: DelegatedSendOutcome; code?: string };

export const DELEGATED_INVITE_STATES = ['open', 'redeemed', 'cancelled', 'closed', 'expired', 'joined'] as const;
export type DelegatedInviteState = (typeof DELEGATED_INVITE_STATES)[number];
