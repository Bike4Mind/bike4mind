/**
 * @vitest-environment node
 *
 * Guard for the SES bounce/complaint pipeline (infra/sesFeedback.ts): SES -> default EventBridge bus
 * -> rule -> SQS (+DLQ) -> the sesFeedback worker, with the DLQ alarmed and replayable, and every
 * resource created only on stages that send campaign mail (never on a preview).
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
  it('refuses to enable on a transport other than SES', () => {
    expect(sesFeedback).toContain("if (sesFeedbackEnabled && mailTransport !== 'ses') {");
    expect(sesFeedback).toContain("throw new Error('SES_FEEDBACK_EVENTS requires MAIL_TRANSPORT=ses');");
  });

  it('publishes only bounces and complaints, to the default EventBridge bus (no SNS topic)', () => {
    expect(sesFeedback).toContain("matchingEventTypes: ['BOUNCE', 'COMPLAINT']");
    expect(sesFeedback).toContain(
      "eventBridgeDestination: { eventBusArn: aws.cloudwatch.getEventBusOutput({ name: 'default' }).arn }"
    );
    expect(sesFeedback).not.toMatch(/aws\.sns\.|snsDestination/);
  });

  it("routes only this stage's SES bounces and complaints to the queue, and lets only the rule send", () => {
    expect(sesFeedback).toContain("source: ['aws.ses']");
    expect(sesFeedback).toContain("eventType: ['Bounce', 'Complaint']");
    expect(sesFeedback).toContain("mail: { tags: { 'ses:configuration-set': [sesConfigurationSet] } }");
    expect(sesFeedback).toContain("Principal: { Service: 'events.amazonaws.com' }");
    expect(sesFeedback).toContain("Condition: { ArnEquals: { 'aws:SourceArn': sourceArn } }");
    expect(sesFeedback).toContain("allowRuleToSend('SesFeedbackQueuePolicy', sesFeedbackQueue, rule.arn)");
    expect(sesFeedback).toContain("allowRuleToSend('SesFeedbackQueueDLQPolicy', sesFeedbackQueueDLQ, rule.arn)");
  });

  it('delivers to a queue with a DLQ on both sides, consumed by the worker', () => {
    expect(sesFeedback).toMatch(/dlq: \{\s*queue: sesFeedbackQueueDLQ\.arn,\s*retry: 3,/);
    expect(sesFeedback).toContain('deadLetterConfig: { arn: sesFeedbackQueueDLQ.arn }');
    expect(sesFeedback).toContain("handler: 'apps/workers/src/queueHandlers/sesFeedback.dispatch'");
    expect(sesFeedback).toContain('batch: { partialResponses: true }');
  });

  it('creates every resource only on campaign-mail stages, never on a preview', () => {
    expect(sesFeedback).toMatch(/sesFeedbackEnabled =\s*!isPreviewStage &&/);
    expect(sesFeedback).toContain("PRODUCTION_STAGES.includes($app.stage) && mailTransport === 'ses'");
    expect(sesFeedback).toContain("sesFeedbackEventsSetting === 'true'");
    expect(sesFeedback).toContain("sesFeedbackEnabled ? new sst.aws.Queue('sesFeedbackQueueDLQ'");
    expect(sesFeedback).toContain("sesFeedbackQueueDLQ\n  ? new sst.aws.Queue('sesFeedbackQueue'");
    expect(sesFeedback).toContain('sesFeedbackQueue?.subscribe(');
    expect(sesFeedback).toContain('if (sesFeedbackQueue && sesFeedbackQueueDLQ && sesConfigurationSet) {');
    expect(contract.deployEnv).toContain('SES_FEEDBACK_EVENTS');
  });

  it('registers the DLQ for alarms (monitored stages only), the replay console and the registry', () => {
    const dlqAlarms = read('infra/dlqAlarms.ts');
    expect(dlqAlarms).toMatch(/if \(sesFeedbackQueueDLQ\) \{\s*createDlqAlarms\(\{\s*label: 'ses-feedback',/);
    expect(dlqAlarms.indexOf("label: 'ses-feedback'")).toBeGreaterThan(dlqAlarms.indexOf('if (isMonitoredStage) {'));
    const web = read('infra/web.ts');
    expect(web).toContain("...(sesFeedbackQueueDLQ && { 'ses-feedback': sesFeedbackQueueDLQ.url })");
    // Replay resolves the registry's sourceQueue through sourceQueueUrls.
    const sourceQueueUrls = web.slice(web.indexOf("new sst.Linkable('sourceQueueUrls'"));
    expect(sourceQueueUrls).toContain('...(sesFeedbackQueue && { sesFeedbackQueue: sesFeedbackQueue.url })');
    expect(read('packages/server-utils/src/utils/dlqRegistry.ts')).toContain("sourceQueue: 'sesFeedbackQueue'");
  });
});
