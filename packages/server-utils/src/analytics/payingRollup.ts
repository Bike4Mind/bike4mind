import { ANALYTICS_UNKNOWN_COUNTRY, Organization } from '@bike4mind/database';
import { MRR_MATCH } from '../admin/subscriptionsList/subscriptionMrr';
import { SubscriptionOwnerType } from '../lib/subscriptions/types';
import { Subscription } from '../models/Subscription';
import { resolveUserCountries } from './countryRollup';
import { isCountedUser, type CountingContext, type UserFlags } from './signupCohort';

const OBJECT_ID = /^[a-f\d]{24}$/i;
const BATCH = 1000;

export type PayingRow = { ownerType: string; ownerId: string };

/**
 * The user who pays for each paying subscription: a personal subscriber themself, an organization's
 * billing owner (Organization.userId) for an org. null when an org row has no resolvable owner.
 */
export function payerOf(row: PayingRow, orgOwners: ReadonlyMap<string, string>): string | null {
  if (row.ownerType === SubscriptionOwnerType.User) return row.ownerId;
  return orgOwners.get(row.ownerId) ?? null;
}

/**
 * Paying subscriptions by their payer's country, one count per subscription as Revenue's Paying customers
 * counts them, minus those whose payer is outside the Active users population (isCountedUser). A payer
 * that cannot be resolved lands in Unknown, as an orphaned user counts in Active users.
 */
export function payingByCountry(
  payers: readonly (string | null)[],
  users: ReadonlyMap<string, UserFlags>,
  ctx: CountingContext,
  countries: ReadonlyMap<string, string>
): Record<string, number> {
  const counts = new Map<string, number>();
  for (const payer of payers) {
    if (payer !== null && !isCountedUser(users.get(payer), ctx)) continue;
    const country = (payer !== null && countries.get(payer)) || ANALYTICS_UNKNOWN_COUNTRY;
    counts.set(country, (counts.get(country) ?? 0) + 1);
  }
  return Object.fromEntries([...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}

/** The payer of every paying subscription right now (the same rows as Revenue's Paying customers). */
export async function loadPayers(deadlineMs: number): Promise<(string | null)[]> {
  const rows = await Subscription.find(MRR_MATCH).select('ownerType ownerId').maxTimeMS(deadlineMs).lean<PayingRow[]>();
  const orgIds = [
    ...new Set(rows.filter(row => row.ownerType === SubscriptionOwnerType.Organization).map(row => row.ownerId)),
  ].filter(id => OBJECT_ID.test(id));
  const orgOwners = new Map<string, string>();
  for (let i = 0; i < orgIds.length; i += BATCH) {
    const orgs = await Organization.find({ _id: { $in: orgIds.slice(i, i + BATCH) } })
      .select('userId')
      .maxTimeMS(deadlineMs)
      .lean<{ _id: unknown; userId?: unknown }[]>();
    for (const org of orgs) if (org.userId) orgOwners.set(String(org._id), String(org.userId));
  }
  return rows.map(row => payerOf(row, orgOwners));
}

/** Resolves the payers' countries as of `asOf` and splits the paying subscriptions by them. */
export async function payingCountries(
  payers: readonly (string | null)[],
  asOf: Date,
  { users, ctx, deadlineMs }: { users: ReadonlyMap<string, UserFlags>; ctx: CountingContext; deadlineMs: number }
): Promise<Record<string, number>> {
  const ids = payers.filter((payer): payer is string => payer !== null && isCountedUser(users.get(payer), ctx));
  const countries = await resolveUserCountries(ids, asOf, { deadlineMs });
  return payingByCountry(payers, users, ctx, countries);
}
