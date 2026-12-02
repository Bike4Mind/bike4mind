// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const readInfra = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');

const blockFrom = (source: string, start: string, length = 1500) => {
  const at = source.indexOf(start);
  expect(at).toBeGreaterThanOrEqual(0);
  return source.slice(at, at + length);
};

describe('detection clear-case digest dead letter', () => {
  it('sends the daily cron to its DLQ and lets the rule write to it', () => {
    const cron = blockFrom(readInfra('cron.ts'), "new sst.aws.Cron('detectionClearCaseDigest'");
    expect(cron).toContain('transform: detectionClearCaseDigestDeadLetter.functionTarget,');
    expect(cron).toContain('...detectionClearCaseDigestDeadLetter.ruleTarget.target,');
    expect(cron).toContain('retries: 0,');
    // Clearing SST's default input keeps the ScheduledEvent carrying event.time that bounds the window.
    expect(cron).toContain('input: undefined,');
    expect(readInfra('cron.ts')).toContain(
      'detectionClearCaseDigestDeadLetter.allowRules([$util.output(detectionClearCaseDigest)]);'
    );
  });

  it('alarms on the DLQ and exposes it to the Dead letters tab', () => {
    const alarm = blockFrom(readInfra('dlqAlarms.ts'), 'if (detectionClearCaseDigestDeadLetter)', 300);
    expect(alarm).toContain('queue: detectionClearCaseDigestDeadLetter.queue,');
    expect(readInfra('web.ts')).toContain(
      "'detection-clear-case-digest': detectionClearCaseDigestDeadLetter.queue.url"
    );
  });
});
