/**
 * @vitest-environment node
 *
 * Guard for the SES bounce/complaint pipeline (infra/sesFeedback.ts): SES -> SNS -> SQS (+DLQ) ->
 * the sesFeedback worker, with the DLQ alarmed and replayable, and the event destination added to
 * the shared configuration set only where it is meant to be.
 *
 * Text-matched, not executed: infra/ is an SST program and does not load outside `sst`.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

const read = (rel: string) => readFileSync(join(__dirname, '..', '..', rel), 'utf8');
const sesFeedback = read('infra/sesFeedback.ts');
const contract = JSON.parse(read('infra/deploy-contract.json')) as { deployEnv: string[] };

describe('SES feedback pipeline wiring', () => {
  it('publishes only bounces and complaints to the topic', () => {
    expect(sesFeedback).toContain("matchingEventTypes: ['BOUNCE', 'COMPLAINT']");
    expect(sesFeedback).toContain('snsDestination: { topicArn: sesFeedbackTopic.arn }');
  });

  it('lets only SES in this account publish, and only the topic send to the queue', () => {
    expect(sesFeedback).toContain("Principal: { Service: 'ses.amazonaws.com' }");
    expect(sesFeedback).toContain("StringEquals: { 'AWS:SourceAccount': account }");
    expect(sesFeedback).toContain("Condition: { ArnEquals: { 'aws:SourceArn': topicArn } }");
  });

  it('delivers raw SES events to a queue with a DLQ, consumed by the worker', () => {
    expect(sesFeedback).toContain("protocol: 'sqs'");
    expect(sesFeedback).toContain('rawMessageDelivery: true');
    expect(sesFeedback).toMatch(/dlq: \{\s*queue: sesFeedbackQueueDLQ\.arn,\s*retry: 3,/);
    expect(sesFeedback).toContain("handler: 'apps/workers/src/queueHandlers/sesFeedback.dispatch'");
    expect(sesFeedback).toContain('batch: { partialResponses: true }');
  });

  it('adds the event destination only on production SES stages unless overridden', () => {
    expect(sesFeedback).toContain("PRODUCTION_STAGES.includes($app.stage) && mailTransport === 'ses'");
    expect(sesFeedback).toContain("sesFeedbackEventsSetting === 'true'");
    expect(contract.deployEnv).toContain('SES_FEEDBACK_EVENTS');
  });

  it('registers the DLQ for alarms, the replay console and the registry', () => {
    expect(read('infra/dlqAlarms.ts')).toMatch(/label: 'ses-feedback',[\s\S]*?queue: sesFeedbackQueueDLQ,/);
    expect(read('infra/web.ts')).toContain("'ses-feedback': sesFeedbackQueueDLQ.url");
    expect(read('packages/server-utils/src/utils/dlqRegistry.ts')).toContain("sourceQueue: 'sesFeedbackQueue'");
  });
});
