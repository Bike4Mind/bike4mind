import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { userService } from '@bike4mind/services';
import { z } from 'zod';

/** The largest cohort one replay accepts; the cohort labeler writes no more than this. */
export const MAX_REPLAY_SAMPLES = 100_000;

const replaySchema = z
  .object({
    policy: userService.signupRiskPolicySchema,
    samples: z
      .array(
        z
          .object({
            cohort: z.enum(['suspected', 'legitimate']),
            /** Present only when the cohort was labeled with --include-account-ids. */
            accountId: z
              .string()
              .regex(/^[a-f0-9]{24}$/)
              .optional(),
            signupCredits: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
            signals: z.partialRecord(
              z.enum(userService.SIGNUP_RISK_SIGNALS),
              z.union([z.boolean(), z.number().finite(), z.null()])
            ),
          })
          .strict()
      )
      .min(1)
      .max(MAX_REPLAY_SAMPLES),
  })
  .strict();

const emptyCounts = () => ({ samples: 0, full: 0, reduced: 0, review: 0, missingObservations: 0 });
const USAGE = `Usage: replaySignupRisk.ts <private-input.json> [--accounts-out <accounts.json>]
Input: enabled policy and samples with cohort, signupCredits, signals. Prints aggregate counts only.
--accounts-out also writes a private list of the accounts the policy would reduce or hold: account id, cohort,
band, the signals that scored and the ruled signals with no recorded value. It is written with mode 600, never
overwritten and never printed, and needs input labeled with --include-account-ids.
Relative paths resolve inside packages/scripts under pnpm --filter: use an absolute path outside the repository.`;

/** A failure whose message is safe to print: it never quotes the private input. */
class ReplayUsageError extends Error {}

function parseReplayInput(input: unknown) {
  const parsed = replaySchema.safeParse(input);
  if (!parsed.success) throw new Error('Invalid replay input: expected a policy and labeled signup observations');
  const { policy, samples } = parsed.data;
  if (!policy.enabled) throw new Error('Replay requires an enabled policy');
  return { policy, samples };
}

/** Reads private observations without querying production or writing user data. Returns aggregates only. */
export function replaySignupRisk(input: unknown) {
  const { policy, samples } = parseReplayInput(input);
  const cohorts = { suspected: emptyCounts(), legitimate: emptyCounts() };
  for (const sample of samples) {
    const decision = userService.evaluateSignupRisk(policy, sample.signals, sample.signupCredits);
    const counts = cohorts[sample.cohort];
    counts.samples += 1;
    counts[decision.band] += 1;
    if (decision.missing.length > 0) counts.missingObservations += 1;
  }
  return cohorts;
}

export type AffectedAccount = {
  accountId: string;
  cohort: 'suspected' | 'legitimate';
  band: 'reduced' | 'review';
  signals: userService.SignupRiskSignal[];
  /** Ruled signals with no recorded value; explains a hold that no signal scored. */
  missing: userService.SignupRiskSignal[];
};

/** The accounts the policy would reduce or hold. Private: write it to a protected file, never to the console. */
export function listAffectedAccounts(input: unknown): AffectedAccount[] {
  const { policy, samples } = parseReplayInput(input);
  // evaluateSignupRisk names every matched rule, including one weighted 0 that added nothing.
  const weighted = new Set(policy.rules.filter(rule => rule.weight > 0).map(rule => rule.signal));
  return samples.flatMap(({ accountId, cohort, signals, signupCredits }) => {
    // Checked for every sample, so a partly identified input cannot yield a silently short list.
    if (!accountId) throw new ReplayUsageError('Input has no account ids; label it with --include-account-ids');
    const { band, reasons, missing } = userService.evaluateSignupRisk(policy, signals, signupCredits);
    return band === 'full'
      ? []
      : [{ accountId, cohort, band, signals: reasons.filter(signal => weighted.has(signal)), missing }];
  });
}

async function writeAccountList(path: string, accounts: AffectedAccount[]) {
  try {
    await writeFile(path, `${JSON.stringify(accounts, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    const exists = error instanceof Error && 'code' in error && error.code === 'EEXIST';
    throw new ReplayUsageError(
      exists ? '--accounts-out already exists and is never overwritten' : 'Could not write --accounts-out'
    );
  }
}

function readArguments() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: { 'accounts-out': { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    });
  } catch {
    throw new ReplayUsageError('Invalid arguments');
  }
}

async function main() {
  const { values, positionals } = readArguments();
  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const [inputPath] = positionals;
  const accountsOut = values['accounts-out'];
  if (!inputPath || positionals.length !== 1) throw new ReplayUsageError('Expected one private input path');
  if (accountsOut === '') throw new ReplayUsageError('--accounts-out needs a file path');
  const input: unknown = JSON.parse(await readFile(inputPath, 'utf8'));
  const counts = replaySignupRisk(input);
  if (accountsOut) await writeAccountList(accountsOut, listAffectedAccounts(input));
  process.stdout.write(`${JSON.stringify(counts, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    const reason = error instanceof ReplayUsageError ? error.message : 'check the private input file and policy';
    console.error(`Signup risk replay failed: ${reason}\n${USAGE}`);
    process.exitCode = 1;
  });
}
