/**
 * A data subject request from someone without an account: export or erase every record keyed by
 * their email address (the data holder registry's `matchBy: 'email'` references). Logic:
 * @bike4mind/server-utils/dataSubject/emailSubjectRequest.ts.
 *
 * Refused when an address is an account's current or previous email: such a request goes through
 * that account's export or erasure on its admin profile, which also covers what is keyed by user id.
 *
 *   pnpm --filter @bike4mind/scripts db:email-data-subject --email person@example.com
 *       dry run: per collection, what an erasure would delete, anonymize or keep
 *   pnpm --filter @bike4mind/scripts db:email-data-subject --email person@example.com --export out.json
 *       writes every record naming the person to out.json (keep it outside the checkout)
 *   pnpm --filter @bike4mind/scripts db:email-data-subject --email person@example.com --execute
 *       erases, lists anything still naming the person, and records an admin audit entry
 * Repeat --email for each address the requester gives. Run in an SST shell for the stage.
 */

import { writeFile } from 'node:fs/promises';
import { connectDB } from '@bike4mind/database';
import {
  accountlessSubject,
  eraseEmailSubject,
  exportEmailSubject,
  previewEmailSubjectErasure,
} from '@bike4mind/server-utils/dataSubject/emailSubjectRequest';

function flagValues(argv: readonly string[], flag: string): string[] {
  return argv.flatMap((value, index) => {
    if (value !== flag) return [];
    const next = argv[index + 1];
    if (!next || next.startsWith('--')) throw new Error(`${flag} needs a value`);
    return [next];
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const emails = flagValues(argv, '--email');
  const [exportFile, ...extraExports] = flagValues(argv, '--export');
  const execute = argv.includes('--execute');
  if (emails.length === 0) throw new Error('Pass at least one --email');
  if (extraExports.length > 0) throw new Error('Pass --export once');
  if (exportFile && execute) throw new Error('--export and --execute are separate runs: export first');

  const [{ Resource }, { Config }] = await Promise.all([import('sst'), import('../utils/config')]);
  await connectDB(Config.MONGODB_URI.replace('%STAGE%', Resource.App.stage));
  const subject = await accountlessSubject(emails);

  if (exportFile) {
    const result = await exportEmailSubject(subject);
    await writeFile(exportFile, JSON.stringify(result, null, 2), { mode: 0o600 });
    const count = Object.values(result.records).reduce((total, records) => total + records.length, 0);
    console.log(`Exported ${count} record(s) to ${exportFile}`);
    if (Object.keys(result.failed).length > 0) {
      console.error('Incomplete: these reference queries failed', JSON.stringify(result.failed));
      process.exit(1);
    }
    process.exit(0);
  }

  if (!execute) {
    console.log(JSON.stringify(await previewEmailSubjectErasure(subject), null, 2));
    console.log('Dry run only. Re-run with --execute to erase.');
    process.exit(0);
  }

  const { remaining, unclassified } = await eraseEmailSubject(subject);
  console.log(JSON.stringify({ remaining, unclassified }, null, 2));
  process.exit(remaining.length > 0 || unclassified.length > 0 ? 1 : 0);
}

main().catch(error => {
  console.error('[email-data-subject] failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});
