#!/usr/bin/env tsx

/**
 * Lowers every user and organization balance above the credit balance cap to the cap, paid credits
 * included. Logic and guarantees: ./balanceCapCleanup.ts.
 *
 * Dry run by default: prints the affected accounts as CSV (type, id, email or org name, balance,
 * credits to remove), largest balance first, then the totals. Review the dry run before --apply.
 * --apply lowers each account in its own transaction, conditioned on the balance still being over the
 * cap, with one balance_cap_cleanup ledger deduction per account. Each account is lowered at most once:
 * a rerun skips any account with an earlier balance_cap_cleanup row, so credits bought after the cap
 * ships are never taken.
 *
 * Flags:
 *   --apply    write the deductions
 *
 * Usage (inside an SST shell so the Mongo URI resolves; MONGODB_URI in the environment overrides it):
 *   npx sst shell --stage <stage> -- sh -c 'cd packages/scripts && npx tsx src/balance-cap-cleanup.ts [--apply]'
 */

import { parseArgs } from 'node:util';
import { connectDB, mongoose } from '@bike4mind/database';
import { Resource } from 'sst';
import { Config } from '../utils/config';
import {
  CSV_HEADER,
  findOverCapAccounts,
  lowerToCap,
  toCsvLine,
  totalsOf,
  type CleanupTotals,
  type OverCapAccount,
} from './balanceCapCleanup';

// Strict: an unknown or malformed flag (say, --apply=true) fails instead of running as something else.
function parseFlags() {
  const { values } = parseArgs({ options: { apply: { type: 'boolean', default: false } }, strict: true });
  return { apply: values.apply };
}

const formatTotals = (label: string, totals: CleanupTotals) =>
  [
    `${label}:`,
    `  users: ${totals.users} (${totals.userCredits} credits)`,
    `  organizations: ${totals.organizations} (${totals.organizationCredits} credits)`,
    `  all: ${totals.users + totals.organizations} (${totals.userCredits + totals.organizationCredits} credits)`,
  ].join('\n');

async function main() {
  const { apply } = parseFlags();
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
    if (accounts.length > 0) console.log('Dry run only. Re-run with --apply to lower these balances.');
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
