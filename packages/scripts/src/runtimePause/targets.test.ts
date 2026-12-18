import { describe, expect, it } from 'vitest';
import {
  PAUSE_TAG_KEYS,
  pauseRecordFromTags,
  pauseRecordToTags,
  queueNameFromArn,
  ruleNameFromPhysicalName,
  toTagValue,
} from './targets';

describe('runtime pause targets', () => {
  it('derives the SST component name from a queue', () => {
    const arn = (name: string) => ['arn', 'aws', 'sqs', 'us-east-2', '000000000000', name].join(':');
    expect(queueNameFromArn(arn('bike4mind-production-fabFileVectorizeQueue-mnbvkxzs'))).toBe('fabFileVectorize');
    expect(queueNameFromArn(arn('bike4mind-dev-emailJobQueue-abcdefhk.fifo'))).toBe('emailJob');
    expect(queueNameFromArn(arn('pr-some-feature-1234-riskEvidenceQueue-stuvwxza'))).toBe('riskEvidence');
    expect(queueNameFromArn(arn('lakeInconsistencyModelDetectionQueue-stuvwxza'))).toBe(
      'lakeInconsistencyModelDetection'
    );
  });

  it('derives the cron name from an SST rule, and the logical name from a raw Pulumi rule', () => {
    expect(ruleNameFromPhysicalName('bike4mind-production-spendMonitorRule-sstuvwxz')).toBe('spendMonitor');
    expect(ruleNameFromPhysicalName('AnalyticsRollupSchedule-a1b2c3d')).toBe('AnalyticsRollupSchedule');
  });

  it('round-trips a pause record through tags', () => {
    const record = {
      priorState: 'ENABLED' as const,
      pausedAt: '2026-12-03T10:00:00.000Z',
      pausedBy: 'ops/alice',
      reason: 'db maintenance',
    };
    expect(pauseRecordFromTags(pauseRecordToTags(record))).toEqual(record);
  });

  it('treats a resource without the prior-state tag as not paused by this tool', () => {
    expect(pauseRecordFromTags({ [PAUSE_TAG_KEYS.reason]: 'x' })).toBeUndefined();
  });

  it('replaces characters a tag value cannot hold', () => {
    expect(toTagValue('upgrade (Mongo 8), see notes!')).toBe('upgrade -Mongo 8-- see notes-');
    expect(toTagValue('x'.repeat(300))).toHaveLength(256);
  });
});
