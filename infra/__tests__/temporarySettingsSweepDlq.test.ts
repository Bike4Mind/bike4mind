// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const readInfra = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');

describe('temporary settings sweep dead letter', () => {
  it('registers a DLQ alarm for the cron-sourced queue', () => {
    const source = readInfra('dlqAlarms.ts');
    const start = source.indexOf('if (temporarySettingsSweepDeadLetter)');
    expect(start).toBeGreaterThan(-1);
    const block = source.slice(start, source.indexOf('\n  }\n', start));
    expect(block).toContain('queue: temporarySettingsSweepDeadLetter.queue,');
  });

  it('dead-letters the cron run, does not retry it, and links the public artifact bucket', () => {
    const source = readInfra('cron.ts');
    const block = source.slice(source.indexOf("new sst.aws.Cron('temporarySettingsSweep'"));
    const cron = block.slice(0, block.indexOf('if (temporarySettingsSweep && temporarySettingsSweepDeadLetter)'));
    expect(cron).toContain("schedule: 'rate(5 minutes)',");
    expect(cron).toContain('transform: temporarySettingsSweepDeadLetter.functionTarget,');
    expect(cron).toContain('...temporarySettingsSweepDeadLetter.ruleTarget.target,');
    expect(cron).toContain('retries: 0,');
    expect(cron).toContain('link: [...allSecrets, appFilesBucket],');
  });
});
