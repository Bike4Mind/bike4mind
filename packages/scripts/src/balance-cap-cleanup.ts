#!/usr/bin/env tsx

/**
 * Lowers every user and organization balance above the credit balance cap to the cap, paid credits
 * included. Logic and guarantees: ./balanceCapCleanup.ts.
 *
 * Dry run by default: prints the affected accounts as CSV (type, id, email or org name, balance,
 * credits to remove), largest balance first, then the totals. Review the dry run before --apply.
 * --apply lowers each account in its own transaction, conditioned on the balance still being over the
 * cap, with one balance_cap_cleanup ledger deduction per account. This is a one-time PRELAUNCH
 * operation: --apply requires --confirm-prelaunch. It includes paid credits and must not run after
 * launch. The per-account ledger guard only protects accounts already lowered; accounts previously
 * below the cap can buy credits later and would still be lowered on a subsequent run.
 *
 * Flags:
 *   --apply                write the deductions
 *   --confirm-prelaunch    acknowledge this runs before launch and includes paid credits
 *
 * Usage (inside an SST shell so the Mongo URI resolves; MONGODB_URI in the environment overrides it):
 *   npx sst shell --stage <stage> -- sh -c 'cd packages/scripts && npx tsx src/balance-cap-cleanup.ts [--apply --confirm-prelaunch]'
 */

import { connectDB, mongoose } from '@bike4mind/database';
import { Resource } from 'sst';
import { parseBalanceCapCleanupFlags } from './balanceCapCleanupFlags';
import {
  CSV_HEADER,
  findOverCapAccounts,
  lowerToCap,
  toCsvLine,
  totalsOf,
  type CleanupTotals,
  type OverCapAccount,
} from './balanceCapCleanup';

const formatTotals = (label: string, totals: CleanupTotals) =>
  [
    `${label}:`,
    `  users: ${totals.users} (${totals.userCredits} credits)`,
    `  organizations: ${totals.organizations} (${totals.organizationCredits} credits)`,
    `  all: ${totals.users + totals.organizations} (${totals.userCredits + totals.organizationCredits} credits)`,
  ].join('\n');

async function main() {
  const { apply } = parseBalanceCapCleanupFlags(process.argv.slice(2));
  const { Config } = await import('../utils/config');
  const stage = Resource.App.stage;

  await connectDB((process.env.MONGODB_URI ?? Config.MONGODB_URI).replace('%STAGE%', stage));

  console.log(`Stage: ${stage}`);
  console.log(`Mode: ${apply ? 'APPLY' : 'DRY RUN (no writes)'}`);

  const accounts = await findOverCapAccounts();
  console.log(CSV_HEADER);
  accounts.forEach(account => console.log(toCsvLine(account)));
  console.log(
    formatTotals(
      'Over the cap',
      totalsOf(accounts.map(({ ownerType, creditsToRemove }) => ({ ownerType, credits: creditsToRemove })))
    )
  );

  if (!apply) {
    if (accounts.length > 0)
      console.log('Dry run only. Before launch only, re-run with --apply --confirm-prelaunch to lower these balances.');
    return 0;
  }

  const lowered: { ownerType: OverCapAccount['ownerType']; credits: number }[] = [];
  let unchanged = 0;
  let alreadyCleaned = 0;
  let failed = 0;
  for (const account of accounts) {
    try {
      const outcome = await lowerToCap(account);
      if (outcome.status === 'lowered') lowered.push({ ownerType: outcome.ownerType, credits: outcome.creditsRemoved });
      else if (outcome.status === 'already_cleaned') alreadyCleaned += 1;
      else unchanged += 1;
    } catch (error) {
      failed += 1;
      console.error(
        `FAILED ${account.ownerType} ${account.id}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  console.log(formatTotals('Lowered', totalsOf(lowered)));
  console.log(`Already at or under the cap: ${unchanged}`);
  console.log(`Skipped, lowered by an earlier run: ${alreadyCleaned}`);
  console.log(`Failed: ${failed}`);
  return failed > 0 ? 1 : 0;
}

main()
  .then(async code => {
    await mongoose.disconnect();
    process.exit(code);
  })
  .catch(error => {
    // Message only: a driver error object can carry connection details.
    console.error('[balance-cap-cleanup] failed:', error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
