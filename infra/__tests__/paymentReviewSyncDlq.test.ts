// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const readInfra = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');

describe('payment review sync dead letter', () => {
  it('registers a DLQ alarm for the cron-sourced queue', () => {
    const source = readInfra('dlqAlarms.ts');
    const block = source.slice(
      source.indexOf('if (paymentReviewSyncDeadLetter)'),
      source.indexOf('if (accountDeletionSweepDeadLetter)')
    );
    expect(block).toContain('queue: paymentReviewSyncDeadLetter.queue,');
  });

  it('points both sides of the cron invoke at the queue and lets the rule deliver to it', () => {
    const source = readInfra('cron.ts');
    const block = source.slice(source.indexOf("new sst.aws.Cron('paymentReviewSync'"));
    expect(block).toContain('transform: paymentReviewSyncDeadLetter.functionTarget,');
    expect(block).toContain('...paymentReviewSyncDeadLetter.ruleTarget.target,');
    expect(block).toContain('paymentReviewSyncDeadLetter.allowRules([$util.output(paymentReviewSyncCron)]);');
  });
});
