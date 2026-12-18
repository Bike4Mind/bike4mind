import { CreditHolderType, ORG_CREDIT_BALANCE_CAP, USER_CREDIT_BALANCE_CAP } from '@bike4mind/common';
import {
  CreditTransaction,
  Organization,
  User,
  creditTransactionRepository,
  withTransaction,
} from '@bike4mind/database';

/**
 * Lowers every balance above the credit balance cap (b4m-core/common/src/creditBalanceCap.ts) to the
 * cap, paid credits included: users to USER_CREDIT_BALANCE_CAP, organizations to ORG_CREDIT_BALANCE_CAP.
 * Each lowering writes one generic_deduct ledger row for the credits removed. PRELAUNCH ONLY:
 * the ledger guard skips previously lowered accounts, but does not protect later purchases by an
 * account that was below the cap during the first run. The CLI requires explicit confirmation.
 */

export const BALANCE_CAP_CLEANUP_REASON = 'balance_cap_cleanup';
/** Stamped on the ledger row's metadata so the rows of this cleanup can be found together. */
export const BALANCE_CAP_CLEANUP_OPERATION = 'balance-cap-cleanup';

type CappedHolderType = CreditHolderType.User | CreditHolderType.Organization;

/** The only account fields the cleanup reads or reports. */
export type OverCapAccount = {
  ownerType: CappedHolderType;
  id: string;
  /** Email for a user, name for an organization; empty when the account has none. */
  label: string;
  currentCredits: number;
  creditsToRemove: number;
};

export type CleanupOutcome = OverCapAccount & {
  /**
   * 'lowered' wrote the deduction; 'not_over_cap' found the balance already at or under the cap;
   * 'already_cleaned' skipped an account an earlier run lowered, so credits bought since are kept.
   */
  status: 'lowered' | 'not_over_cap' | 'already_cleaned';
  /** The credits actually removed, from the balance read by the atomic update. */
  creditsRemoved: number;
};

const CAPS: Record<CappedHolderType, number> = {
  [CreditHolderType.User]: USER_CREDIT_BALANCE_CAP,
  [CreditHolderType.Organization]: ORG_CREDIT_BALANCE_CAP,
};

/** Sets the balance to `cap` only while it is above it; returns the balance the update read, or null. */
async function lowerBalance(ownerType: CappedHolderType, id: string, cap: number): Promise<number | null> {
  const filter = { _id: id, currentCredits: { $gt: cap } };
  const update = { $set: { currentCredits: cap } };
  const projection = { currentCredits: 1 };
  const before =
    ownerType === CreditHolderType.User
      ? await User.findOneAndUpdate(filter, update, {
          returnDocument: 'before',
          runValidators: true,
          projection,
        }).lean<{
          currentCredits: number;
        } | null>()
      : await Organization.findOneAndUpdate(filter, update, {
          returnDocument: 'before',
          runValidators: true,
          projection,
        }).lean<{
          currentCredits: number;
        } | null>();
  return before ? before.currentCredits : null;
}

/** Every user and organization over its cap, largest balance first. */
export async function findOverCapAccounts(): Promise<OverCapAccount[]> {
  const [users, organizations] = await Promise.all([
    User.find({ currentCredits: { $gt: USER_CREDIT_BALANCE_CAP } }, { email: 1, currentCredits: 1 }).lean<
      { _id: unknown; email?: string | null; currentCredits: number }[]
    >(),
    Organization.find({ currentCredits: { $gt: ORG_CREDIT_BALANCE_CAP } }, { name: 1, currentCredits: 1 }).lean<
      { _id: unknown; name?: string | null; currentCredits: number }[]
    >(),
  ]);
  const accounts: OverCapAccount[] = [
    ...users.map(user => ({
      ownerType: CreditHolderType.User as const,
      id: String(user._id),
      label: user.email ?? '',
      currentCredits: user.currentCredits,
      creditsToRemove: user.currentCredits - USER_CREDIT_BALANCE_CAP,
    })),
    ...organizations.map(organization => ({
      ownerType: CreditHolderType.Organization as const,
      id: String(organization._id),
      label: organization.name ?? '',
      currentCredits: organization.currentCredits,
      creditsToRemove: organization.currentCredits - ORG_CREDIT_BALANCE_CAP,
    })),
  ];
  return accounts.sort((a, b) => b.currentCredits - a.currentCredits || a.id.localeCompare(b.id));
}

/**
 * Lowers one account to its cap and writes the matching deduction, in one transaction. The update is
 * conditioned on the balance still being over the cap, so a rerun, or a balance spent below the cap
 * since the dry run, changes nothing; the credits removed come from the balance that update read.
 */
export async function lowerToCap(account: OverCapAccount): Promise<CleanupOutcome> {
  const cap = CAPS[account.ownerType];
  const removed = await withTransaction(async () => {
    // Once per account: purchases land past the cap by design, so a rerun must not take them back.
    if (await CreditTransaction.exists({ ownerId: account.id, reason: BALANCE_CAP_CLEANUP_REASON })) return null;
    const balanceBefore = await lowerBalance(account.ownerType, account.id, cap);
    if (balanceBefore === null) return 0;
    const creditsRemoved = balanceBefore - cap;
    const row = await creditTransactionRepository.createTransaction('generic_deduct', {
      ownerId: account.id,
      ownerType: account.ownerType,
      credits: -creditsRemoved,
      reason: BALANCE_CAP_CLEANUP_REASON,
      description: 'Balance lowered to the credit balance cap',
      metadata: {
        operation: BALANCE_CAP_CLEANUP_OPERATION,
        balanceBefore,
        balanceAfter: cap,
        cap,
      },
    });
    if (!row) throw new Error(`Ledger row for ${account.ownerType} ${account.id} was not written`);
    return creditsRemoved;
  });
  if (removed === null) return { ...account, status: 'already_cleaned', creditsRemoved: 0 };
  return { ...account, status: removed > 0 ? 'lowered' : 'not_over_cap', creditsRemoved: removed };
}

export type CleanupTotals = {
  users: number;
  organizations: number;
  userCredits: number;
  organizationCredits: number;
};

export function totalsOf(rows: readonly { ownerType: CappedHolderType; credits: number }[]): CleanupTotals {
  const totals: CleanupTotals = { users: 0, organizations: 0, userCredits: 0, organizationCredits: 0 };
  for (const { ownerType, credits } of rows) {
    if (credits <= 0) continue;
    if (ownerType === CreditHolderType.User) {
      totals.users += 1;
      totals.userCredits += credits;
    } else {
      totals.organizations += 1;
      totals.organizationCredits += credits;
    }
  }
  return totals;
}

const csvField = (value: string | number) => {
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

export const CSV_HEADER = 'type,id,emailOrName,currentCredits,creditsToRemove';

/** One CSV line per account; only the reported fields, so nothing else about an account is printed. */
export const toCsvLine = ({ ownerType, id, label, currentCredits, creditsToRemove }: OverCapAccount) =>
  [ownerType, id, label, currentCredits, creditsToRemove].map(csvField).join(',');
