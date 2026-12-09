import { sweepCompletionSynchrony } from './completionSynchronySweep';
import type { Context } from 'aws-lambda';
import { Logger } from '@bike4mind/observability';
import {
  COMPLETION_SEQUENCE_POLICY_VERSION,
  COMPLETION_SEQUENCE_WINDOW_HOURS,
  type ShadowDetectionItem,
} from '@bike4mind/common';
import {
  adminSettingsRepository,
  connectDB,
  loadCompletionSequenceEvents,
  shadowDetectionRepository,
} from '@bike4mind/database';
import { userService } from '@bike4mind/services';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils';
import { Config } from '@bike4mind/server-utils/utils/config';
import { consistsOnlyOfInternalActors, findInternalActorIds } from '@bike4mind/server-utils/security/internalActors';
import { Resource } from 'sst';

export async function sweepCompletionSequences({
  now,
  onRecordError = () => undefined,
  load = loadCompletionSequenceEvents,
  findInternalIds = findInternalActorIds,
  record = (input: Parameters<typeof shadowDetectionRepository.recordCompletionSequence>[0]) =>
    shadowDetectionRepository.recordCompletionSequence(input),
}: {
  now: Date;
  onRecordError?: (error: unknown) => void;
  load?: typeof loadCompletionSequenceEvents;
  findInternalIds?: typeof findInternalActorIds;
  record?: typeof shadowDetectionRepository.recordCompletionSequence;
}) {
  const scan = await load(now);
  const result = userService.findCompletionSequences(scan.events);
  const internalIds = await findInternalIds([...new Set(result.patterns.flatMap(pattern => pattern.userIds))]).catch(
    () => new Set<string>()
  );
  const recorded = { created: 0, updated: 0, unchanged: 0 };
  let failed = 0;
  let skippedInternal = 0;
  for (const pattern of result.patterns) {
    // A pattern of staff, service and test accounts only is our own automation; one external member keeps it.
    if (consistsOnlyOfInternalActors(pattern.userIds, internalIds)) {
      skippedInternal += 1;
      continue;
    }
    const { userIds, ...metrics } = pattern;
    const input: Omit<ShadowDetectionItem, 'id' | 'verdict' | 'verdicts' | 'revision'> = {
      detector: 'completionSequence',
      policyVersion: COMPLETION_SEQUENCE_POLICY_VERSION,
      wouldAction: 'none',
      userIds,
      detectedAt: now,
      group: null,
      network: null,
      payment: null,
      summary: `${userIds.length} accounts repeated the same completion settlement order across ${pattern.rounds} rounds; coordination only, review required`,
      windowMinutes: COMPLETION_SEQUENCE_WINDOW_HOURS * 60,
      completionSequence: {
        ...metrics,
        source: 'completion_usage_ledger',
        windowHours: COMPLETION_SEQUENCE_WINDOW_HOURS,
        eventsScanned: scan.rowsScanned,
        scanTruncated: scan.truncated || result.truncated,
      },
      signals: [
        {
          key: 'orderedAccounts',
          label: 'Accounts in repeated settlement order',
          observed: userIds.length,
          threshold: 3,
        },
        { key: 'repeatedRounds', label: 'Disjoint observed rounds', observed: pattern.rounds, threshold: 2 },
        {
          key: 'scanTruncated',
          label: 'Observation coverage capped',
          observed: Number(scan.truncated || result.truncated),
          threshold: null,
        },
      ],
    };
    try {
      recorded[await record(input)] += 1;
    } catch (error) {
      failed += 1;
      onRecordError(error);
    }
  }
  return {
    rowsScanned: scan.rowsScanned,
    accountsScanned: scan.accountsScanned,
    scanTruncated: scan.truncated || result.truncated,
    ambiguousTimestamps: result.ambiguousTimestamps,
    patterns: result.patterns.length,
    skippedInternal,
    recorded,
    failed,
  };
}

export async function handler(_event: unknown, context: Context) {
  const logger = new Logger().withMetadata({
    requestId: context.awsRequestId,
    functionName: context.functionName,
    stage: Resource.App.stage,
  });
  await connectDB(Config.MONGODB_URI.replace('%STAGE%', Resource.App.stage), logger);
  const settings = await getSettingsMap(
    { adminSettings: adminSettingsRepository },
    { skipCache: true, names: ['shadowDetectionRecordingEnabled'] }
  );
  if (!getSettingsValue('shadowDetectionRecordingEnabled', settings, true)) return;
  const failures: string[] = [];
  try {
    const report = await sweepCompletionSequences({
      now: new Date(),
      onRecordError: error =>
        logger.error('Completion sequence observation failed to record', { error: String(error) }),
    });
    logger.log('Completion sequence observation sweep finished', report);
    if (report.failed > 0) failures.push(`Completion sequence sweep failed to record ${report.failed} observation(s)`);
  } catch (error) {
    logger.error('Completion sequence observation sweep failed', { error: String(error) });
    failures.push(`Completion sequence sweep failed: ${String(error)}`);
  }
  // Independent detectors: one failing must not skip the other.
  try {
    const synchrony = await sweepCompletionSynchrony({
      now: new Date(),
      onRecordError: error =>
        logger.error('Synchronized completion evidence operation failed', { error: String(error) }),
    });
    logger.log('Synchronized completion observation sweep finished', synchrony);
    if (synchrony.failed > 0) failures.push(`Synchrony sweep failed to record ${synchrony.failed} observation(s)`);
  } catch (error) {
    logger.error('Synchronized completion observation sweep failed', { error: String(error) });
    failures.push(`Synchrony sweep failed: ${String(error)}`);
  }
  if (failures.length) throw new Error(failures.join('; '));
}
