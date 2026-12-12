#!/usr/bin/env tsx

/**
 * Read-only replay of the v3 signup network burst policy over stored v2 shadow detections, to
 * compare precision against the graded set. Rules: server-utils/src/auth/signupNetworkBurstReplay.ts.
 *
 * Flags:
 *   --min-uncorroborated <n>  signupNetworkAlertMinUncorroboratedPerIp in effect (default 3)
 *   --max-per-asn <n>         signupNetworkAlertMaxPerAsn in effect (default 0, off)
 *   --since <iso>             only detections recorded at or after this time
 *   --limit <n>               newest detections read (default 20000); a warning says when it was hit
 *   --report <path>           write detection id, verdict and replay reason per detection (no IPs).
 *                             Keep it outside the repo.
 *
 * Usage (inside an SST shell so the Mongo URI resolves):
 *   npx sst shell --stage <stage> pnpm --filter @bike4mind/scripts replay:signup-burst-policy \
 *     --report /tmp/replay.json
 */

import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { connectDB, shadowDetectionRepository } from '@bike4mind/database';
import {
  REPLAYED_SIGNUP_BURST_POLICY_VERSION,
  replaySignupBurstV3,
  summarizeSignupBurstReplay,
} from '@bike4mind/server-utils/auth/signupNetworkBurstReplay';
import { Resource } from 'sst';
import { Config } from '../utils/config';

function intAtLeast(min: number, name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  // Number('') is 0, so an empty flag value would otherwise pass as zero.
  const value = raw.trim() === '' ? NaN : Number(raw);
  if (!Number.isInteger(value) || value < min) throw new Error(`--${name} must be an integer >= ${min}: ${raw}`);
  return value;
}
const positiveInt = (name: string, raw: string | undefined, fallback: number) => intAtLeast(1, name, raw, fallback);
const nonNegativeInt = (name: string, raw: string | undefined, fallback: number) => intAtLeast(0, name, raw, fallback);

function parseFlags() {
  const { values } = parseArgs({
    options: {
      'min-uncorroborated': { type: 'string' },
      'max-per-asn': { type: 'string' },
      since: { type: 'string' },
      limit: { type: 'string' },
      report: { type: 'string' },
    },
    strict: true,
  });
  const since = values.since === undefined ? null : new Date(values.since);
  if (since && Number.isNaN(since.getTime())) throw new Error(`--since is not a date: ${values.since}`);
  // pnpm runs the script from the package directory; resolve against where the operator stood.
  const reportPath = values.report && resolve(process.env.INIT_CWD ?? process.cwd(), values.report);
  return {
    minUncorroboratedPerIp: positiveInt('min-uncorroborated', values['min-uncorroborated'], 3),
    maxPerAsn: nonNegativeInt('max-per-asn', values['max-per-asn'], 0),
    limit: positiveInt('limit', values.limit, 20_000),
    since,
    reportPath,
  };
}

const percent = (value: number | null) => (value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`);

async function main() {
  const { minUncorroboratedPerIp, maxPerAsn, limit, since, reportPath } = parseFlags();
  const stage = Resource.App.stage;
  await connectDB((process.env.MONGODB_URI ?? Config.MONGODB_URI).replace('%STAGE%', stage));
  console.log(`Stage: ${stage} (read-only)`);

  const { data, truncated } = await shadowDetectionRepository.list({ detector: 'signupNetworkBurst', limit });
  if (truncated) console.warn(`WARNING: more than ${limit} detections; only the newest ${limit} were read.`);
  const detections = since ? data.filter(detection => detection.detectedAt >= since) : data;

  const opts = { minUncorroboratedPerIp, maxPerAsn };
  const summary = summarizeSignupBurstReplay(detections, opts);
  console.log(
    `Replayed ${summary.replayed} v${REPLAYED_SIGNUP_BURST_POLICY_VERSION} detection(s); skipped ${summary.skippedOtherPolicy} from other policy versions.`
  );
  console.table(summary.byVerdict);
  console.log('Dropped on shared egress:', summary.droppedBySharedEgress);
  console.log(
    'Not read by v2 on shared egress (outcome unknown, counted as not recorded):',
    summary.notReadBySharedEgress
  );
  console.log(`Precision v2 ${percent(summary.precision.v2)} -> v3 ${percent(summary.precision.v3)}`);
  console.log(
    'Approximate: v2 never recorded siblingBlocked or siblingLockstep, or read corroboration on a hosting-labelled relay (v3 may record more); v2 kept common JA4 matches and truncated deleted scans (v3 may record fewer).'
  );

  if (reportPath) {
    const rows = detections
      .filter(detection => detection.policyVersion === REPLAYED_SIGNUP_BURST_POLICY_VERSION)
      .map(detection => ({ id: detection.id, verdict: detection.verdict, ...replaySignupBurstV3(detection, opts) }));
    writeFileSync(reportPath, JSON.stringify(rows, null, 2));
    console.log(`Per-detection report: ${reportPath}`);
  }
  process.exit(0);
}

main().catch(error => {
  console.error('[replay-signup-burst-policy] failed:', error);
  process.exit(1);
});
