/**
 * Refunds request credit holds that were never settled or refunded: the process serving the request died
 * between reserve and settle (Lambda timeout, OOM, crash), so the reserved credits would stay locked forever.
 * Chat turns, requests and platform-key completions record these holds with a one-hour expiry. A request
 * still running after its deadline can also be refunded; completed settlement receipts are excluded.
 *
 * Each hold is claimed (its pending row deleted) in the same transaction as its refund. Settlement marks
 * the same pending row atomically with its billing writes (a chat turn's: its balance move only), so only
 * one terminal outcome can commit.
 * A refund that fails rolls the claim back for the next run to retry.
 *
 * Schedule: rate(15 minutes) (infra/cron.ts creditHoldSweep).
 * Self-host: apps/workers/src/selfhost/creditHoldSweep.ts.
 */
import { StandardUnit } from '@aws-sdk/client-cloudwatch';
import {
  completionRunRepository,
  connectDB,
  organizationRepository,
  pendingCreditHoldRepository,
  userRepository,
  withTransaction,
} from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import { creditService } from '@bike4mind/services';
import { emitMetrics as putMetrics } from '@bike4mind/server-utils/utils/cloudwatch';
import { withCronHeartbeat } from '@bike4mind/server-utils/status/cronHeartbeat';
import { Config } from '@bike4mind/server-utils/utils/config';
import { Resource } from 'sst';
import { registerOrgAlertObserver } from '@bike4mind/server-utils/organizations/registerOrgAlertObserver';

registerOrgAlertObserver();

const logger = new Logger({ metadata: { service: 'creditHoldSweep' } });

const CLOUDWATCH_NAMESPACE = 'Lumina5/CreditHolds';
// Per-run cap; a backlog drains over successive runs, oldest first.
export const CREDIT_HOLD_SWEEP_LIMIT = 200;

export interface CreditHoldSweepResult {
  candidates: number;
  reclaimed: number;
  reclaimedCredits: number;
  alreadyClaimed: number;
  failed: number;
}

async function sweepCreditHolds({
  now = new Date(),
  emitMetrics = true,
}: { now?: Date; emitMetrics?: boolean } = {}): Promise<CreditHoldSweepResult> {
  const expired = await pendingCreditHoldRepository.findExpired(now, CREDIT_HOLD_SWEEP_LIMIT);
  const result: CreditHoldSweepResult = {
    candidates: expired.length,
    reclaimed: 0,
    reclaimedCredits: 0,
    alreadyClaimed: 0,
    failed: 0,
  };

  for (const candidate of expired) {
    try {
      const hold = await withTransaction(async () => {
        const claimed = await pendingCreditHoldRepository.claimExpired(candidate.id, now);
        if (claimed) {
          await creditService.releaseCreditHold(claimed, {
            users: userRepository,
            organizations: organizationRepository,
          });
          // A completion's run budget claim goes back with its hold; the run's budget itself is untouched.
          if (claimed.runClaim) await completionRunRepository.releaseClaim(claimed.runClaim, 0);
        }
        return claimed;
      });
      if (!hold) {
        result.alreadyClaimed++;
        continue;
      }
      result.reclaimed++;
      result.reclaimedCredits += hold.reservedCredits;
      logger.warn('[creditHoldSweep] refunded expired credit hold', {
        holdId: hold.id,
        ownerId: hold.ownerId,
        ownerType: hold.ownerType,
        featureLabel: hold.featureLabel,
        reservedCredits: hold.reservedCredits,
        expiresAt: hold.expiresAt.toISOString(),
      });
    } catch (err) {
      result.failed++;
      logger.error('[creditHoldSweep] expired credit hold refund failed - retried next run', {
        holdId: candidate.id,
        ownerId: candidate.ownerId,
        ownerType: candidate.ownerType,
        reservedCredits: candidate.reservedCredits,
        err,
      });
    }
  }

  if (emitMetrics) {
    // Emitted every run, zero included, so a missing datapoint means the sweep itself stopped.
    const dimensions = { Stage: Resource.App.stage };
    await putMetrics(CLOUDWATCH_NAMESPACE, [
      { name: 'ExpiredHoldsReclaimed', value: result.reclaimed, dimensions, unit: StandardUnit.Count },
      { name: 'ReclaimedCredits', value: result.reclaimedCredits, dimensions, unit: StandardUnit.Count },
      { name: 'ExpiredHoldRefundFailures', value: result.failed, dimensions, unit: StandardUnit.Count },
    ]);
  }

  logger.info('[creditHoldSweep] sweep complete', { ...result, capped: expired.length === CREDIT_HOLD_SWEEP_LIMIT });
  return result;
}

export const runCreditHoldSweep = withCronHeartbeat('creditHoldSweep', sweepCreditHolds);

export async function handler(): Promise<CreditHoldSweepResult> {
  await connectDB(Config.MONGODB_URI.replace('%STAGE%', Resource.App.stage));
  return runCreditHoldSweep();
}
