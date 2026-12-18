// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const resources = vi.hoisted(() => ({
  runsScheduledJobs: true,
  alarm: vi.fn(function (_name: string, _args: Record<string, unknown>) {}),
  topic: { arn: 'slack-topic' } as { arn: string } | undefined,
  oobTopic: { arn: 'email-topic' } as { arn: string } | undefined,
}));

vi.mock('../constants', () => ({
  get runsScheduledJobs() {
    return resources.runsScheduledJobs;
  },
}));
vi.mock('../dlqAlarms', () => ({
  get dlqAlarmTopic() {
    return resources.topic;
  },
  get oobAlarmTopic() {
    return resources.oobTopic;
  },
}));
vi.mock('@bike4mind/infra', async () => ({
  ...(await import('../../b4m-core/infra/src/stageGating')),
  ...(await import('../../b4m-core/infra/src/statusPageMetricSpecs')),
}));

const SITE_ENV = {
  STATUS_PAGE_URL: 'https://status.example.com',
  STATUS_SNAPSHOT_BUCKET: 'snapshots',
  STATUS_PRIVATE_BUCKET: 'private',
  STATUS_SNAPSHOT_REGION: 'us-east-2',
  STATUS_EXTERNAL_WATCH_REGION: 'us-west-2',
};

async function load(stage: string, env: Record<string, string | undefined>) {
  vi.resetModules();
  vi.stubGlobal('$app', { name: 'test-app', stage });
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  return import('../statusPageAlarms');
}

const names = () => resources.alarm.mock.calls.map(([name]) => name);
const args = (name: string) => resources.alarm.mock.calls.find(([logical]) => logical === name)![1];

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of ['STATUS_PAGE_ENABLED', ...Object.keys(SITE_ENV)]) vi.stubEnv(key, undefined);
  vi.stubGlobal('aws', { cloudwatch: { MetricAlarm: resources.alarm } });
  resources.runsScheduledJobs = true;
  resources.topic = { arn: 'slack-topic' };
  resources.oobTopic = { arn: 'email-topic' };
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('status page alarms', () => {
  it('puts the Slack dead-man on dev once the deploy flag is on, with no email target', async () => {
    await load('dev', { STATUS_PAGE_ENABLED: 'true' });
    expect(names()).toEqual(['statusPagePublishStalled']);
    expect(args('statusPagePublishStalled')).toMatchObject({
      namespace: 'Lumina5/StatusPage',
      metricName: 'PublishSucceeded',
      statistic: 'Sum',
      period: 300,
      evaluationPeriods: 2,
      comparisonOperator: 'LessThanThreshold',
      threshold: 1,
      treatMissingData: 'breaching',
      alarmActions: ['slack-topic'],
    });
  });

  it('creates nothing without the flag, off the scheduled stages, or without a Slack topic', async () => {
    await load('dev', {});
    expect(names()).toEqual([]);

    resources.runsScheduledJobs = false;
    await load('pr123', { STATUS_PAGE_ENABLED: 'true' });
    expect(names()).toEqual([]);

    resources.runsScheduledJobs = true;
    resources.topic = undefined;
    await load('dev', { STATUS_PAGE_ENABLED: 'true' });
    expect(names()).toEqual([]);
  });

  it('adds the email dead-man and the impairment alarm on production only with the status URL, even with the flag off', async () => {
    await load('production', SITE_ENV);
    expect(names()).toEqual([
      'statusPagePublishStalledEmail',
      'statusPageUnacknowledgedImpairment',
      'statusPageExternalCheckStale',
    ]);
    expect(args('statusPagePublishStalledEmail')).toMatchObject({
      metricName: 'PublishSucceeded',
      treatMissingData: 'breaching',
      alarmActions: ['slack-topic', 'email-topic'],
    });
    expect(args('statusPageUnacknowledgedImpairment')).toMatchObject({
      namespace: 'Lumina5/StatusPage',
      metricName: 'UnacknowledgedImpairments',
      statistic: 'Maximum',
      period: 60,
      evaluationPeriods: 1,
      comparisonOperator: 'GreaterThanOrEqualToThreshold',
      threshold: 1,
      alarmActions: ['slack-topic', 'email-topic'],
    });
    expect(args('statusPageExternalCheckStale')).toMatchObject({
      namespace: 'Lumina5/StatusPage',
      metricName: 'ExternalCheckAgeSeconds',
      statistic: 'Minimum',
      period: 60,
      evaluationPeriods: 5,
      comparisonOperator: 'GreaterThanThreshold',
      threshold: 300,
      treatMissingData: 'notBreaching',
      alarmActions: ['slack-topic'],
    });
  });

  it('keeps a single dead-man on production when the flag is on and the URL is set', async () => {
    await load('production', { ...SITE_ENV, STATUS_PAGE_ENABLED: 'true' });
    expect(names()).toEqual([
      'statusPagePublishStalledEmail',
      'statusPageUnacknowledgedImpairment',
      'statusPageExternalCheckStale',
    ]);
  });

  it('creates no external check alarm on a status site with no watch region', async () => {
    await load('production', { ...SITE_ENV, STATUS_EXTERNAL_WATCH_REGION: undefined });
    expect(names()).toEqual(['statusPagePublishStalledEmail', 'statusPageUnacknowledgedImpairment']);
  });

  it('creates no email target and no impairment alarm on production without the URL', async () => {
    await load('production', { STATUS_PAGE_ENABLED: 'true' });
    expect(names()).toEqual(['statusPagePublishStalled']);
  });

  it('fails the deploy when the email topic is missing for a configured site', async () => {
    resources.oobTopic = undefined;
    await expect(load('production', SITE_ENV)).rejects.toThrow('require dlqAlarmTopic and oobAlarmTopic');
  });
});
