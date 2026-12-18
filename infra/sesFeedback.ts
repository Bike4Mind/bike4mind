/**
 * SES bounce and complaint feedback for outbound mail.
 *
 * SES configuration set event destination (Bounce, Complaint) -> SNS topic -> sesFeedbackQueue (+DLQ)
 * -> apps/workers/src/queueHandlers/sesFeedback.ts, which suppresses the address and marks the
 * campaign send attempt. The queue is subscribed to the topic rather than an HTTP endpoint, so no
 * SNS signature check is needed: only SES in this account may publish to the topic (topic policy)
 * and only the topic may send to the queue (queue policy).
 *
 * The topic, queues and consumer deploy on every stage (idle cost is nil; previews skip the
 * consumer). The event destination is what makes SES publish, and it is added to the configuration
 * set the deployer names in SES_CONFIGURATION_SET, which this stack does not own. Personal stages
 * share one configuration set (infra/personalMailDefaults.ts), so the destination is on by default
 * only on production stages sending via SES. SES_FEEDBACK_EVENTS=true|false overrides that.
 */
import { PRODUCTION_STAGES } from '@bike4mind/infra';
import { allSecrets } from './secrets';
import { DEFAULT_LAMBDA_ENVIRONMENT, isPreviewStage } from './constants';
import { subscribeUnlessPreview } from './previewQueueConsumers';
import { lambdaVpc } from './vpc';
import { mailTransport, sesConfigurationSet } from './mailTransport';

const sesFeedbackEventsSetting = process.env.SES_FEEDBACK_EVENTS?.trim().toLowerCase();
const sesFeedbackEventsEnabled =
  sesFeedbackEventsSetting === undefined || sesFeedbackEventsSetting === ''
    ? PRODUCTION_STAGES.includes($app.stage) && mailTransport === 'ses'
    : sesFeedbackEventsSetting === 'true';

if (sesFeedbackEventsEnabled && !sesConfigurationSet) {
  throw new Error('SES_FEEDBACK_EVENTS requires SES_CONFIGURATION_SET');
}

const partition = aws.getPartitionOutput().partition;
const region = aws.getRegionOutput().name;
const accountId = aws.getCallerIdentityOutput().accountId;

export const sesFeedbackTopic = new aws.sns.Topic('SesFeedbackTopic');

// SNS rejects a policy whose statements do not each carry a unique Sid.
new aws.sns.TopicPolicy('SesFeedbackTopicPolicy', {
  arn: sesFeedbackTopic.arn,
  policy: $util.all([sesFeedbackTopic.arn, partition, region, accountId]).apply(([topicArn, part, reg, account]) =>
    JSON.stringify({
      Version: '2012-10-17',
      Statement: [
        {
          Sid: 'AllowSesPublish',
          Effect: 'Allow',
          Principal: { Service: 'ses.amazonaws.com' },
          Action: 'sns:Publish',
          Resource: topicArn,
          Condition: {
            StringEquals: { 'AWS:SourceAccount': account },
            ArnLike: { 'AWS:SourceArn': `arn:${part}:ses:${reg}:${account}:configuration-set/*` },
          },
        },
      ],
    })
  ),
});

export const sesFeedbackQueueDLQ = new sst.aws.Queue('sesFeedbackQueueDLQ', {});

export const sesFeedbackQueue = new sst.aws.Queue('sesFeedbackQueue', {
  // Above the consumer's 1-minute timeout, so a slow invocation is not redelivered mid-run.
  visibilityTimeout: '2 minutes',
  dlq: {
    queue: sesFeedbackQueueDLQ.arn,
    retry: 3,
  },
});

new aws.sqs.QueuePolicy('SesFeedbackQueuePolicy', {
  queueUrl: sesFeedbackQueue.url,
  policy: $util.all([sesFeedbackQueue.arn, sesFeedbackTopic.arn]).apply(([queueArn, topicArn]) =>
    JSON.stringify({
      Version: '2012-10-17',
      Statement: [
        {
          Sid: 'AllowSesFeedbackTopic',
          Effect: 'Allow',
          Principal: { Service: 'sns.amazonaws.com' },
          Action: 'sqs:SendMessage',
          Resource: queueArn,
          Condition: { ArnEquals: { 'aws:SourceArn': topicArn } },
        },
      ],
    })
  ),
});

// Raw delivery: the queue message body is the SES event itself, not an SNS envelope.
new aws.sns.TopicSubscription('SesFeedbackQueueSubscription', {
  topic: sesFeedbackTopic.arn,
  protocol: 'sqs',
  endpoint: sesFeedbackQueue.arn,
  rawMessageDelivery: true,
});

export const sesFeedbackQueueSubscription = subscribeUnlessPreview(
  isPreviewStage,
  'sesFeedbackQueue',
  sesFeedbackQueue,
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

export const sesFeedbackEventDestination = sesFeedbackEventsEnabled
  ? new aws.sesv2.ConfigurationSetEventDestination('SesFeedbackEventDestination', {
      configurationSetName: sesConfigurationSet,
      eventDestinationName,
      eventDestination: {
        enabled: true,
        matchingEventTypes: ['BOUNCE', 'COMPLAINT'],
        snsDestination: { topicArn: sesFeedbackTopic.arn },
      },
    })
  : undefined;
