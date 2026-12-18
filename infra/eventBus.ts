import { allSecrets } from './secrets';
import { websocketApi } from './websocket';
import { DEFAULT_LAMBDA_ENVIRONMENT } from './constants';
import { lambdaVpc } from './vpc';
import { fabFileBucket, generatedImagesBucket, appFilesBucket } from './buckets';
import { eventBus } from './bus';
import {
  notebookCurationQueue,
  overwatchAnalyticsEmitDLQ,
  riskEvidenceQueue,
  riskEvidenceQueueDLQ,
  sreFixQueue,
  sreFixQueueDLQ,
} from './queues';
import { createEventBusDeadLetter } from './eventBusDeadLetter';
import { otcEmailConfigurationSet } from './otcEmailMetrics';
import { mailTransportEnvironment, sesSendPermissions } from './mailTransport';
import { appUrlForLambdaEnv } from './router';
import { mailBodyEnvironment, mailBodyGetPermission } from './mailBodyOffload';
import { alarmSlackMentionFunctionArgs } from './alarmSlackMention';

// Stripe events
const billingEventsDLQ = new sst.aws.Queue('billingEventsDLQ', {
  transform: {
    queue: {
      messageRetentionSeconds: 1209600, // 14 days for forensics investigation
    },
  },
});
const billingEventsDeadLetter = createEventBusDeadLetter('billingEventsDLQ', billingEventsDLQ);

const stripeInvoicePaymentSucceededSubscription = eventBus.subscribe(
  'stripe-invoice-payment-succeeded',
  {
    handler: 'apps/workers/src/events/stripe/invoicePaymentSucceeded.handler',
    runtime: 'nodejs24.x',
    // overwatchAnalyticsEmitDLQ: billing analytics emits that ingest refused are dead-lettered there.
    link: [...allSecrets, websocketApi, eventBus, overwatchAnalyticsEmitDLQ],
    vpc: lambdaVpc,
    timeout: '1 minute',
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
      APP_URL: $dev ? 'http://localhost:3000' : appUrlForLambdaEnv(),
    },
    // Lumina5/Entitlements skip metrics (emitMetric in the handler + plan-lookup miss
    // in handleUserSubscriptionInvoice).
    permissions: [
      {
        actions: ['cloudwatch:PutMetricData'],
        resources: ['*'],
      },
      billingEventsDeadLetter.sendPermission,
    ],
    transform: billingEventsDeadLetter.functionTarget,
  },
  {
    pattern: {
      detailType: ['stripe.invoice.payment_succeeded'],
    },
    transform: billingEventsDeadLetter.ruleTarget,
  }
);

const stripeCustomerSubscriptionUpdatedSubscription = eventBus.subscribe(
  'stripe-customer-subscription-updated',
  {
    handler: 'apps/workers/src/events/stripe/customerSubscriptionUpdated.handler',
    runtime: 'nodejs24.x',
    // overwatchAnalyticsEmitDLQ: billing analytics emits that ingest refused are dead-lettered there.
    link: [...allSecrets, websocketApi, eventBus, overwatchAnalyticsEmitDLQ],
    vpc: lambdaVpc,
    timeout: '1 minute',
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
      APP_URL: $dev ? 'http://localhost:3000' : appUrlForLambdaEnv(),
    },
    // Lumina5/Entitlements reconcile metrics (emitMetric in the handler).
    permissions: [
      {
        actions: ['cloudwatch:PutMetricData'],
        resources: ['*'],
      },
      billingEventsDeadLetter.sendPermission,
    ],
    transform: billingEventsDeadLetter.functionTarget,
  },
  {
    pattern: {
      detailType: ['stripe.cus.sub.updated'],
    },
    transform: billingEventsDeadLetter.ruleTarget,
  }
);

billingEventsDeadLetter.allowRules([
  stripeInvoicePaymentSucceededSubscription,
  stripeCustomerSubscriptionUpdatedSubscription,
]);

// Email events
const emailEventsDLQ = new sst.aws.Queue('emailEventsDLQ', {
  transform: {
    queue: {
      messageRetentionSeconds: 1209600, // 14 days for forensics investigation
    },
  },
});
const emailEventsDeadLetter = createEventBusDeadLetter('emailEventsDLQ', emailEventsDLQ);

// Recipient domains the worker drops instead of handing to the transport. The E2E suites sign up
// and invite synthetic test.com users on every non-production stage, and SES would otherwise
// bounce those and count them against the stage's configuration set metrics.
const mailSinkDomains = $app.stage === 'production' ? '' : 'test.com';

export const emailSendSubscription = eventBus.subscribe(
  'email-send',
  {
    handler: 'apps/workers/src/events/sendEmail.handler',
    runtime: 'nodejs24.x',
    link: [...allSecrets, websocketApi, eventBus],
    vpc: lambdaVpc,
    environment: {
      ...mailBodyEnvironment(appFilesBucket),
      ...DEFAULT_LAMBDA_ENVIRONMENT,
      OTC_SES_CONFIGURATION_SET: otcEmailConfigurationSet?.name ?? '',
      ...mailTransportEnvironment,
      MAIL_SINK_DOMAINS: mailSinkDomains,
    },
    permissions: [emailEventsDeadLetter.sendPermission, ...sesSendPermissions, mailBodyGetPermission(appFilesBucket)],
    transform: emailEventsDeadLetter.functionTarget,
  },
  {
    pattern: {
      detailType: ['email.send'],
    },
    transform: emailEventsDeadLetter.ruleTarget,
  }
);

emailEventsDeadLetter.allowRules([emailSendSubscription]);

// Push notifications to first-party native clients (apps/workers/src/events/sendPush.ts).
// The APNS_* credentials are sst.Secrets (infra/secrets.ts, linked through allSecrets) defaulting to
// 'not-configured'; with any of them unset the handler consumes events as a no-op, so stages without
// push credentials need nothing here.
const pushEventsDLQ = new sst.aws.Queue('pushEventsDLQ', {
  transform: {
    queue: {
      messageRetentionSeconds: 1209600, // 14 days for forensics investigation
    },
  },
});
const pushEventsDeadLetter = createEventBusDeadLetter('pushEventsDLQ', pushEventsDLQ);

export const notificationPushSubscription = eventBus.subscribe(
  'notification-push',
  {
    handler: 'apps/workers/src/events/sendPush.handler',
    runtime: 'nodejs24.x',
    link: [...allSecrets],
    // VPC for the database egress path the other Mongo-reading subscribers use; APNs is reached via NAT.
    vpc: lambdaVpc,
    timeout: '30 seconds',
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
      APP_URL: $dev ? 'http://localhost:3000' : appUrlForLambdaEnv(),
    },
    permissions: [pushEventsDeadLetter.sendPermission],
    transform: pushEventsDeadLetter.functionTarget,
  },
  {
    pattern: {
      // One Lambda handles both and routes on the detail-type; a live activity frame shares the push DLQ.
      detailType: ['notification.push', 'notification.liveActivity'],
    },
    transform: pushEventsDeadLetter.ruleTarget,
  }
);

// Relays a finished Studio group to the requester's open sessions (apps/workers/src/events/studioJobCompleted.ts).
// A user-facing notification like push, so it shares the push DLQ; a native notifier adds its own rule on the
// same detail-type.
export const studioJobCompletedSubscription = eventBus.subscribe(
  'studio-job-completed',
  {
    handler: 'apps/workers/src/events/studioJobCompleted.handler',
    runtime: 'nodejs24.x',
    link: [...allSecrets, websocketApi],
    // VPC for the database egress path (websocket connections are read from Mongo).
    vpc: lambdaVpc,
    timeout: '30 seconds',
    environment: { ...DEFAULT_LAMBDA_ENVIRONMENT },
    permissions: [pushEventsDeadLetter.sendPermission],
    transform: pushEventsDeadLetter.functionTarget,
  },
  {
    pattern: { detailType: ['studio.job.completed'] },
    transform: pushEventsDeadLetter.ruleTarget,
  }
);

pushEventsDeadLetter.allowRules([notificationPushSubscription, studioJobCompletedSubscription]);

// Session events
//
// Session enrichment handlers share one dead letter (see infra/eventBusDeadLetter.ts).
const sessionEnrichmentDLQ = new sst.aws.Queue('sessionEnrichmentDLQ', {
  transform: {
    queue: {
      messageRetentionSeconds: 1209600, // 14 days for forensics investigation
    },
  },
});
const sessionEnrichmentDeadLetter = createEventBusDeadLetter('sessionEnrichmentDLQ', sessionEnrichmentDLQ);

const sessionAutoNamingSubscription = eventBus.subscribe(
  'session-auto-name',
  {
    handler: 'apps/workers/src/events/sessionAutoNaming.handler',
    runtime: 'nodejs24.x',
    link: [...allSecrets, fabFileBucket, generatedImagesBucket, appFilesBucket, eventBus],
    vpc: lambdaVpc,
    timeout: '1 minute',
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
    permissions: [
      {
        actions: ['bedrock:*'],
        resources: ['*'],
      },
      sessionEnrichmentDeadLetter.sendPermission,
    ],
    transform: sessionEnrichmentDeadLetter.functionTarget,
  },
  {
    pattern: {
      detailType: ['session.auto_name'],
    },
    transform: sessionEnrichmentDeadLetter.ruleTarget,
  }
);

const sessionSummarizationSubscription = eventBus.subscribe(
  'session-summarize',
  {
    handler: 'apps/workers/src/events/sessionSummarization.handler',
    runtime: 'nodejs24.x',
    link: [...allSecrets, websocketApi, eventBus, fabFileBucket, generatedImagesBucket, appFilesBucket],
    vpc: lambdaVpc,
    timeout: '1 minute',
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
    permissions: [
      {
        actions: ['bedrock:*'],
        resources: ['*'],
      },
      sessionEnrichmentDeadLetter.sendPermission,
    ],
    transform: sessionEnrichmentDeadLetter.functionTarget,
  },
  {
    pattern: {
      detailType: ['session.summarize'],
    },
    transform: sessionEnrichmentDeadLetter.ruleTarget,
  }
);

const sessionContextSummarizationSubscription = eventBus.subscribe(
  'session-context-summarize',
  {
    handler: 'apps/workers/src/events/sessionContextSummarization.handler',
    runtime: 'nodejs24.x',
    link: [...allSecrets, eventBus],
    vpc: lambdaVpc,
    timeout: '2 minutes',
    environment: { ...DEFAULT_LAMBDA_ENVIRONMENT },
    permissions: [{ actions: ['bedrock:*'], resources: ['*'] }, sessionEnrichmentDeadLetter.sendPermission],
    transform: sessionEnrichmentDeadLetter.functionTarget,
  },
  { pattern: { detailType: ['session.context_summarize'] }, transform: sessionEnrichmentDeadLetter.ruleTarget }
);

const sessionTaggingSubscription = eventBus.subscribe(
  'session-tag',
  {
    handler: 'apps/workers/src/events/sessionTagging.handler',
    runtime: 'nodejs24.x',
    link: [...allSecrets, fabFileBucket, generatedImagesBucket, appFilesBucket, eventBus],
    vpc: lambdaVpc,
    timeout: '2 minutes',
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
    permissions: [
      {
        actions: ['bedrock:*'],
        resources: ['*'],
      },
      sessionEnrichmentDeadLetter.sendPermission,
    ],
    transform: sessionEnrichmentDeadLetter.functionTarget,
  },
  {
    pattern: {
      detailType: ['session.tag'],
    },
    transform: sessionEnrichmentDeadLetter.ruleTarget,
  }
);

const briefComposeSubscription = eventBus.subscribe(
  'brief-compose',
  {
    handler: 'apps/workers/src/events/briefCompose.handler',
    runtime: 'nodejs24.x',
    link: [...allSecrets, fabFileBucket, generatedImagesBucket, appFilesBucket, eventBus],
    vpc: lambdaVpc,
    timeout: '2 minutes',
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
    permissions: [
      {
        actions: ['bedrock:*'],
        resources: ['*'],
      },
      sessionEnrichmentDeadLetter.sendPermission,
    ],
    transform: sessionEnrichmentDeadLetter.functionTarget,
  },
  {
    pattern: {
      detailType: ['brief.compose'],
    },
    transform: sessionEnrichmentDeadLetter.ruleTarget,
  }
);

// Runs the operations model over a delegated item (POST /api/v1/delegations); see apps/workers/src/events/delegationProcess.ts.
// The handler throws only while shared files are still being extracted, so the async retries double as the wait.
const delegationProcessSubscription = eventBus.subscribe(
  'delegation-process',
  {
    handler: 'apps/workers/src/events/delegationProcess.handler',
    runtime: 'nodejs24.x',
    link: [...allSecrets, fabFileBucket, generatedImagesBucket, appFilesBucket, eventBus],
    vpc: lambdaVpc,
    timeout: '3 minutes',
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
    permissions: [
      {
        actions: ['bedrock:*'],
        resources: ['*'],
      },
      sessionEnrichmentDeadLetter.sendPermission,
    ],
    transform: sessionEnrichmentDeadLetter.functionTarget,
  },
  {
    pattern: {
      detailType: ['delegation.process'],
    },
    transform: sessionEnrichmentDeadLetter.ruleTarget,
  }
);

sessionEnrichmentDeadLetter.allowRules([
  briefComposeSubscription,
  delegationProcessSubscription,
  sessionAutoNamingSubscription,
  sessionSummarizationSubscription,
  sessionContextSummarizationSubscription,
  sessionTaggingSubscription,
]);

// Notebook Curation and Spider events share one dead letter (see infra/eventBusDeadLetter.ts).
const notebookEventsDLQ = new sst.aws.Queue('notebookEventsDLQ', {
  transform: {
    queue: {
      messageRetentionSeconds: 1209600, // 14 days for forensics investigation
    },
  },
});
const notebookEventsDeadLetter = createEventBusDeadLetter('notebookEventsDLQ', notebookEventsDLQ);

const notebookCurationStartSubscription = eventBus.subscribe(
  'notebook-curation-start',
  {
    handler: 'apps/workers/src/events/notebookCuration.handler',
    runtime: 'nodejs24.x',
    link: [
      ...allSecrets,
      websocketApi,
      eventBus,
      fabFileBucket,
      generatedImagesBucket,
      appFilesBucket,
      notebookCurationQueue,
    ],
    vpc: lambdaVpc,
    timeout: '1 minute',
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
    permissions: [
      {
        actions: ['bedrock:*'],
        resources: ['*'],
      },
      notebookEventsDeadLetter.sendPermission,
    ],
    transform: notebookEventsDeadLetter.functionTarget,
  },
  {
    pattern: {
      detailType: ['notebook.curation.start'],
    },
    transform: notebookEventsDeadLetter.ruleTarget,
  }
);

// Notebook Curation Analytics - logs analytics when curation completes
const notebookCurationAnalyticsSubscription = eventBus.subscribe(
  'notebook-curation-complete-analytics',
  {
    handler: 'apps/workers/src/events/notebookCurationAnalytics.handler',
    runtime: 'nodejs24.x',
    link: [...allSecrets, eventBus],
    vpc: lambdaVpc,
    timeout: '1 minute',
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
    permissions: [notebookEventsDeadLetter.sendPermission],
    transform: notebookEventsDeadLetter.functionTarget,
  },
  {
    pattern: {
      detailType: ['notebook.curation.complete'],
    },
    transform: notebookEventsDeadLetter.ruleTarget,
  }
);

// [DELETION-FOOTPRINT] Pi + Jira history-analysis EventBridge subscriptions
// ('pi-history-analysis-start', 'jira-history-analysis-start') moved to
// @bike4mind/premium-pi (contributeInfra in packages/premium/pi/src/infra.ts)
// during the Pi open-core carve. They attach to this same shared eventBus by
// reference (passed into contributeInfra), with byte-identical logical names for
// URN continuity. The `pi.*` event DEFINITIONS remain in
// apps/client/server/utils/eventBus.ts (referenced via the @server/* alias) —
// re-home'd at M2. The detailType wire strings are unchanged.

// Telemetry Alert events - sends Slack alerts and creates GitHub issues for context telemetry anomalies
// Processes alerts asynchronously so main Lambda can terminate without blocking
// Includes fingerprinting, deduplication, regression detection, and LLM priority determination
const telemetryAlertRuleDLQ = new sst.aws.Queue('telemetryAlertRuleDLQ', {
  transform: {
    queue: {
      messageRetentionSeconds: 1209600, // 14 days for forensics investigation
    },
  },
});
const telemetryAlertDeadLetter = createEventBusDeadLetter('telemetryAlertRuleDLQ', telemetryAlertRuleDLQ);

const telemetryAlertSubscription = eventBus.subscribe(
  'telemetry-alert',
  {
    handler: 'apps/workers/src/events/telemetryAlert.handler',
    runtime: 'nodejs24.x',
    link: [...allSecrets, websocketApi, eventBus],
    vpc: lambdaVpc,
    timeout: '60 seconds', // Increased from 30s to handle GitHub + LLM + Slack operations
    memory: '512 MB', // Increased memory for LLM operations
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
    permissions: [
      {
        actions: ['bedrock:*'],
        resources: ['*'],
      },
      telemetryAlertDeadLetter.sendPermission,
    ],
    transform: telemetryAlertDeadLetter.functionTarget,
  },
  {
    pattern: {
      detailType: ['telemetry.alert'],
    },
    transform: telemetryAlertDeadLetter.ruleTarget,
  }
);

telemetryAlertDeadLetter.allowRules([telemetryAlertSubscription]);

// Moderation escalations (a user entering suspend_pending, a severe-category hit) posted to the abuse
// alarm channel by apps/workers/src/events/moderationEscalationAlert.ts. Published fire-and-forget from
// the chat path, so a failed post retries here and then dead-letters rather than touching the request.
const moderationAlertsDLQ = new sst.aws.Queue('moderationAlertsDLQ', {
  transform: {
    queue: {
      messageRetentionSeconds: 1209600, // 14 days for forensics investigation
    },
  },
});
const moderationAlertsDeadLetter = createEventBusDeadLetter('moderationAlertsDLQ', moderationAlertsDLQ);
const moderationAlertMention = alarmSlackMentionFunctionArgs();

const moderationEscalationSubscription = eventBus.subscribe(
  'moderation-escalation-alert',
  {
    handler: 'apps/workers/src/events/moderationEscalationAlert.handler',
    runtime: 'nodejs24.x',
    link: [...allSecrets],
    // VPC for the database egress path (the account age and funding lookup reads Mongo).
    vpc: lambdaVpc,
    timeout: '30 seconds',
    environment: { ...DEFAULT_LAMBDA_ENVIRONMENT, ...moderationAlertMention.environment },
    permissions: [...moderationAlertMention.permissions, moderationAlertsDeadLetter.sendPermission],
    transform: moderationAlertsDeadLetter.functionTarget,
  },
  {
    pattern: { detailType: ['moderation.escalation'] },
    transform: moderationAlertsDeadLetter.ruleTarget,
  }
);

moderationAlertsDeadLetter.allowRules([moderationEscalationSubscription]);

// Spider events - comprehensive notebook grooming
const spiderSubscription = eventBus.subscribe(
  'spider-start',
  {
    handler: 'apps/workers/src/events/spider.handler',
    link: [...allSecrets, websocketApi, eventBus, fabFileBucket, generatedImagesBucket, appFilesBucket],
    vpc: lambdaVpc,
    timeout: '15 minutes', // Longer timeout for processing many notebooks
    memory: '1024 MB',
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
    permissions: [
      {
        actions: ['bedrock:*'],
        resources: ['*'],
      },
      notebookEventsDeadLetter.sendPermission,
    ],
    transform: notebookEventsDeadLetter.functionTarget,
  },
  {
    pattern: {
      detailType: ['spider.start'],
    },
    transform: notebookEventsDeadLetter.ruleTarget,
  }
);

notebookEventsDeadLetter.allowRules([
  notebookCurationStartSubscription,
  notebookCurationAnalyticsSubscription,
  spiderSubscription,
]);

// Completion events. Defined here rather than in infra/llm.ts, which owns the rules, because
// SlackQuestProcessor (infra/functions.ts) needs the function side too and llm.ts imports it.
const completionEventsDLQ = new sst.aws.Queue('completionEventsDLQ', {
  transform: {
    queue: {
      messageRetentionSeconds: 1209600, // 14 days for forensics investigation
    },
  },
});
const completionEventsDeadLetter = createEventBusDeadLetter('completionEventsDLQ', completionEventsDLQ);

// SRE Diagnostician -> Surgeon handoff. The analysis handler emits
// sre.analysis.completed (apps/client/server/utils/eventBus.ts) and this rule
// routes it to sreFixQueue, replacing the former direct SQS dispatch. Gives a
// single seam for replay/inspection, and future consumers (audit, metrics)
// attach here without touching the analysis Lambda. Failed deliveries go to
// the existing sreFixQueueDLQ via the target's dead-letter config.
const sreFixDispatchSubscription = eventBus.subscribeQueue('SreFixDispatch', sreFixQueue, {
  pattern: {
    detailType: ['sre.analysis.completed'],
  },
  transform: {
    target: targetArgs => {
      targetArgs.deadLetterConfig = { arn: sreFixQueueDLQ.arn };
    },
  },
});

// EventBridge needs SendMessage on the DLQ to deliver failed events (the rule
// target's policy created by subscribeQueue only covers the main queue).
sst.aws.Queue.createPolicy('SreFixQueueDLQEventsPolicy', sreFixQueueDLQ.arn);

// Account behavioral risk evidence. completion.completed is published only for turns with mementos
// enabled (publishMementoCompletion), so this is a freshness nudge for that cohort; the hourly
// signupRiskSweep is the baseline. The input transformer keeps the event's prompt out of the queue and
// its DLQ. Failed deliveries go to riskEvidenceQueueDLQ, which is already alarmed in infra/dlqAlarms.ts.
const riskEvidenceCompletionSubscription = eventBus.subscribeQueue('RiskEvidenceCompletion', riskEvidenceQueue, {
  pattern: {
    detailType: ['completion.completed'],
  },
  transform: {
    target: targetArgs => {
      targetArgs.deadLetterConfig = { arn: riskEvidenceQueueDLQ.arn };
      targetArgs.inputTransformer = {
        inputPaths: { userId: '$.detail.userId' },
        inputTemplate: '{"kind":"completion","userId":<userId>}',
      };
    },
  },
});

sst.aws.Queue.createPolicy('RiskEvidenceQueueDLQEventsPolicy', riskEvidenceQueueDLQ.arn);

export {
  eventBus,
  telemetryAlertDeadLetter,
  moderationAlertsDeadLetter,
  billingEventsDeadLetter,
  emailEventsDeadLetter,
  pushEventsDeadLetter,
  notebookEventsDeadLetter,
  completionEventsDeadLetter,
  sessionEnrichmentDeadLetter,
  sreFixDispatchSubscription,
  riskEvidenceCompletionSubscription,
  briefComposeSubscription,
  delegationProcessSubscription,
  sessionAutoNamingSubscription,
  sessionSummarizationSubscription,
  sessionContextSummarizationSubscription,
  sessionTaggingSubscription,
  stripeInvoicePaymentSucceededSubscription,
  stripeCustomerSubscriptionUpdatedSubscription,
  spiderSubscription,
  telemetryAlertSubscription,
};
