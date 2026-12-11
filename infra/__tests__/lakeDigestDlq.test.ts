// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const readInfra = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');

describe('lake digest infra', () => {
  it('registers a DLQ alarm for the cron-sourced queue', () => {
    const source = readInfra('dlqAlarms.ts');
    const block = source.slice(
      source.indexOf('if (lakeDigestDeadLetter)'),
      source.indexOf('if (organizationRetentionDeadLetter)')
    );
    const verify = (alarm: string) => expect(alarm).toContain('queue: lakeDigestDeadLetter.queue,');
    verify(block);
    expect(() => verify(block.replace('queue: lakeDigestDeadLetter.queue,', ''))).toThrow();
  });

  it('dead-letters the cron run, does not retry it, and may emit its run metric', () => {
    const source = readInfra('cron.ts');
    const start = source.indexOf("new sst.aws.Cron('lakeDigest'");
    const cron = source.slice(start, source.indexOf('if (lakeDigest && lakeDigestDeadLetter)', start));
    const verify = (value: string) => {
      expect(value).toContain('transform: lakeDigestDeadLetter.functionTarget,');
      expect(value).toContain('...lakeDigestDeadLetter.ruleTarget.target,');
      expect(value).toContain('retries: 0,');
      expect(value).toContain("actions: ['cloudwatch:PutMetricData']");
      expect(value).toContain('lakeDigestDeadLetter.sendPermission');
      expect(value).toContain("schedule: 'cron(0 13 * * ? *)'");
    };
    verify(cron);
    for (const part of [
      'retries: 0,',
      "actions: ['cloudwatch:PutMetricData']",
      'transform: lakeDigestDeadLetter.functionTarget,',
    ]) {
      expect(() => verify(cron.replace(part, ''))).toThrow();
    }
  });

  it('alarms on the Failed metric the run emits', () => {
    const source = readInfra('alarms.ts');
    const start = source.indexOf("new aws.cloudwatch.MetricAlarm('lakeDigestFailures'");
    const alarm = source.slice(start, source.indexOf('});', start));
    expect(alarm).toContain("namespace: 'Lumina5/LakeDigest'");
    expect(alarm).toContain("metricName: 'Failed'");
    expect(alarm).toContain("treatMissingData: 'notBreaching'");
  });

  it('exposes the queue url to the DLQ tooling', () => {
    expect(readInfra('web.ts')).toContain("'lake-digest': lakeDigestDeadLetter.queue.url");
  });
});
