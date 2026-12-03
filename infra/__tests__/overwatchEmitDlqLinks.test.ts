// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const readInfra = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');

// Lambdas that reach emitBillingEvent (reportFailure: true) need the emit DLQ url to park a refused event;
// without it the send throws and the event is lost.
describe('overwatch emit dead letter links', () => {
  it('links the queue on the account deletion sweep', () => {
    const source = readInfra('cron.ts');
    const start = source.indexOf("new sst.aws.Cron('accountDeletionSweep'");
    const block = source.slice(start, source.indexOf('permissions: [', start));
    expect(block).toContain('overwatchAnalyticsEmitDLQ,');
  });

  it('links the queue on the account erasure subscription', () => {
    const source = readInfra('queues.ts');
    const start = source.indexOf('const accountErasureQueueSubscription');
    const block = source.slice(start, source.indexOf('permissions: [', start));
    expect(block).toContain('overwatchAnalyticsEmitDLQ,');
  });

  it('declares the queue before the subscriptions that link it', () => {
    const source = readInfra('queues.ts');
    expect(source.indexOf("new sst.aws.Queue('overwatchAnalyticsEmitDLQ'")).toBeLessThan(
      source.indexOf('const accountErasureQueueSubscription')
    );
  });
});
