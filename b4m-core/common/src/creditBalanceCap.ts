import { UnprocessableEntityError } from './errors';
import { CreditHolderType } from './types/entities/CreditHolderTypes';

/**
 * Most a user's balance can reach from unpaid credits (grants, rewards, comps): $1,000 at $6 per 10k.
 * Paid credits and refunds land past it. Constants, not admin settings, so no admin can raise them.
 */
export const USER_CREDIT_BALANCE_CAP = 1_666_667;

/** The organization counterpart of USER_CREDIT_BALANCE_CAP: about $10,000 at $6 per 10k. */
export const ORG_CREDIT_BALANCE_CAP = 16_670_000;

/**
 * Whether a credit addition counts toward the balance cap: 'exempt' for credits the account paid for
 * or already owned (purchases, paid subscription cycles, refunds, hold releases), 'enforce' for the rest.
 */
export type CreditBalanceCapMode = 'enforce' | 'exempt';

/** The cap for a holder type; null for agents, which are funded only from their owner's balance. */
export function creditBalanceCapFor(ownerType: CreditHolderType): number | null {
  if (ownerType === CreditHolderType.User) return USER_CREDIT_BALANCE_CAP;
  if (ownerType === CreditHolderType.Organization) return ORG_CREDIT_BALANCE_CAP;
  return null;
}

/** Room left under `cap`; 0 for a balance already at or over it. */
export function creditBalanceCapRoom(balance: number, cap: number): number {
  return Math.max(cap - balance, 0);
}

/**
 * The cap for a user's own balance once the credits held by their agents are counted. Agent funding and
 * the return on delete are exempt, so without this a user at the cap parks credits in an agent, refills,
 * and takes them back past it.
 */
export function creditBalanceCapNetOfHeld(cap: number, heldCredits: number): number {
  return Math.max(cap - heldCredits, 0);
}

/** The part of `credits` an enforced addition may add to `balance`. Must match incrementCreditsCapped. */
export function cappedCreditAddition(balance: number, credits: number, cap: number): number {
  return Math.min(credits, creditBalanceCapRoom(balance, cap));
}

const formatCredits = (credits: number) => credits.toLocaleString('en-US');

/**
 * An admin grant that would take a balance past its cap. Refused whole rather than clamped, so the admin
 * re-enters an amount that fits; the message states the room left. `heldCredits` is what the user's agents
 * hold, which counts toward the cap alongside `balance`.
 */
export class CreditBalanceCapExceededError extends UnprocessableEntityError {
  public readonly ownerType: CreditHolderType;
  /** Null for an organization the refused grant would have created. */
  public readonly ownerId: string | null;
  public readonly balance: number;
  public readonly heldCredits: number;
  public readonly cap: number;
  public readonly requestedCredits: number;

  constructor({
    ownerType,
    ownerId,
    balance,
    heldCredits = 0,
    cap,
    requestedCredits,
  }: {
    ownerType: CreditHolderType;
    ownerId: string | null;
    balance: number;
    heldCredits?: number;
    cap: number;
    requestedCredits: number;
  }) {
    const room = creditBalanceCapRoom(balance + heldCredits, cap);
    const holder = ownerType === CreditHolderType.Organization ? "This organization's" : "This user's";
    const held = heldCredits > 0 ? `, plus ${formatCredits(heldCredits)} held by their agents` : '';
    super(
      `${holder} balance is ${formatCredits(balance)}${held}. The maximum is ${formatCredits(cap)}, so you can grant up to ${formatCredits(room)}.`,
      { balance, cap, maxGrant: room, ...(heldCredits > 0 ? { heldCredits } : {}) }
    );
    this.name = 'CreditBalanceCapExceededError';
    this.ownerType = ownerType;
    this.ownerId = ownerId;
    this.balance = balance;
    this.heldCredits = heldCredits;
    this.cap = cap;
    this.requestedCredits = requestedCredits;
  }
}

/** Also matches by name, so the check holds when a bundle carries two copies of this module. */
export function isCreditBalanceCapExceededError(error: unknown): error is CreditBalanceCapExceededError {
  return (
    error instanceof CreditBalanceCapExceededError ||
    (error instanceof Error && error.name === 'CreditBalanceCapExceededError')
  );
}

/**
 * Throws CreditBalanceCapExceededError when `credits` would take `balance` plus `heldCredits` (what a
 * user's agents hold) past the holder's cap.
 */
export function assertWithinCreditBalanceCap({
  ownerType,
  ownerId,
  balance,
  heldCredits = 0,
  credits,
}: {
  ownerType: CreditHolderType;
  ownerId: string | null;
  balance: number;
  heldCredits?: number;
  credits: number;
}): void {
  const cap = creditBalanceCapFor(ownerType);
  if (cap === null || credits <= 0 || credits <= creditBalanceCapRoom(balance + heldCredits, cap)) return;
  throw new CreditBalanceCapExceededError({
    ownerType,
    ownerId,
    balance,
    heldCredits,
    cap,
    requestedCredits: credits,
  });
}
