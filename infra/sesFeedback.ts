/**
 * SES bounce and complaint feedback for outbound mail.
 *
 * SES configuration set event destination (Bounce, Complaint) -> the account's default EventBridge
 * bus -> SesFeedbackRule -> sesFeedbackQueue (+DLQ) -> apps/workers/src/queueHandlers/sesFeedback.ts,
 * which suppresses the address and marks the campaign send attempt. SES publishes to the default bus
 * directly (it supports no other bus), so no SNS topic sits in between. Only the rule may send to the
 * queue (queue policy), and the rule matches SES events from this stage's configuration set only.
 *
 * Every resource here exists only on stages that send real campaign mail: production stages sending
 * via SES (`production`, and `dev`, which is the staging tier), or a stage that opts in with
 * SES_FEEDBACK_EVENTS=true (which also needs MAIL_TRANSPORT=ses). SES_FEEDBACK_EVENTS=false turns it off. Never on a preview, whatever the
 * setting. The event destination is added to the configuration set the deployer names in
 * SES_CONFIGURATION_SET, which this stack does not own; SES delivers each event to every destination
 * on the set, so enable it on at most one stage per configuration set. The DLQ alarm is in
 * infra/dlqAlarms.ts (monitored stages).
 */
import { PRODUCTION_STAGES } from '@bike4mind/infra';
import { allSecrets } from './secrets';
import { DEFAULT_LAMBDA_ENVIRONMENT, isPreviewStage } from './constants';
import { lambdaVpc } from './vpc';
import { mailTransport, sesConfigurationSet } from './mailTransport';

const sesFeedbackEventsSetting = process.env.SES_FEEDBACK_EVENTS?.trim().toLowerCase();
export const sesFeedbackEnabled =
  !isPreviewStage &&
  (sesFeedbackEventsSetting === undefined || sesFeedbackEventsSetting === ''
    ? PRODUCTION_STAGES.includes($app.stage) && mailTransport === 'ses'
    : sesFeedbackEventsSetting === 'true');

if (sesFeedbackEnabled && !sesConfigurationSet) {
  throw new Error('SES_FEEDBACK_EVENTS requires SES_CONFIGURATION_SET');
}

if (sesFeedbackEnabled && mailTransport !== 'ses') {
  throw new Error('SES_FEEDBACK_EVENTS requires MAIL_TRANSPORT=ses');
}

export const sesFeedbackQueueDLQ = sesFeedbackEnabled ? new sst.aws.Queue('sesFeedbackQueueDLQ', {}) : undefined;

export const sesFeedbackQueue = sesFeedbackQueueDLQ
  ? new sst.aws.Queue('sesFeedbackQueue', {
      // Above the consumer's 1-minute timeout, so a slow invocation is not redelivered mid-run.
      visibilityTimeout: '2 minutes',
      dlq: {
        queue: sesFeedbackQueueDLQ.arn,
        retry: 3,
      },
    })
  : undefined;

export const sesFeedbackQueueSubscription = sesFeedbackQueue?.subscribe(
  {
    handler: 'apps/workers/src/queueHandlers/sesFeedback.dispatch',
    timeout: '1 minute',
    // In the VPC because it writes MongoDB (docs/architecture/lambda-vpc-audit.md).
    vpc: lambdaVpc,
    link: [...allSecrets],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
  },
  {
    // The handler loops event.Records and reports per-record failures.
    batch: { partialResponses: true },
  }
);

// Name must be unique within the configuration set, which another stage may also publish from.
const eventDestinationName = `feedback-${$app.stage}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64);

function allowRuleToSend(name: string, queue: sst.aws.Queue, ruleArn: $util.Output<string>) {
  return new aws.sqs.QueuePolicy(name, {
    queueUrl: queue.url,
    policy: $util.all([queue.arn, ruleArn]).apply(([queueArn, sourceArn]) =>
      JSON.stringify({
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'AllowSesFeedbackRule',
            Effect: 'Allow',
            Principal: { Service: 'events.amazonaws.com' },
            Action: 'sqs:SendMessage',
            Resource: queueArn,
            Condition: { ArnEquals: { 'aws:SourceArn': sourceArn } },
          },
        ],
      })
    ),
  });
}

if (sesFeedbackQueue && sesFeedbackQueueDLQ && sesConfigurationSet) {
  const rule = new aws.cloudwatch.EventRule('SesFeedbackRule', {
    description: 'SES bounces and complaints from this stage, to the SES feedback queue',
    eventPattern: JSON.stringify({
      source: ['aws.ses'],
      detail: {
        eventType: ['Bounce', 'Complaint'],
        mail: { tags: { 'ses:configuration-set': [sesConfigurationSet] } },
      },
    }),
  });

  new aws.cloudwatch.EventTarget('SesFeedbackRuleTarget', {
    rule: rule.name,
    arn: sesFeedbackQueue.arn,
    // An event EventBridge cannot deliver lands beside the consumer's own failures.
    deadLetterConfig: { arn: sesFeedbackQueueDLQ.arn },
  });

  allowRuleToSend('SesFeedbackQueuePolicy', sesFeedbackQueue, rule.arn);
  allowRuleToSend('SesFeedbackQueueDLQPolicy', sesFeedbackQueueDLQ, rule.arn);

  new aws.sesv2.ConfigurationSetEventDestination('SesFeedbackEventDestination', {
    configurationSetName: sesConfigurationSet,
    eventDestinationName,
    eventDestination: {
      enabled: true,
      matchingEventTypes: ['BOUNCE', 'COMPLAINT'],
      eventBridgeDestination: { eventBusArn: aws.cloudwatch.getEventBusOutput({ name: 'default' }).arn },
    },
  });
}
