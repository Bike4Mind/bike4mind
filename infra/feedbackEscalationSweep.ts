import { DEFAULT_LAMBDA_ENVIRONMENT, runsScheduledJobs } from './constants';
import { allSecrets } from './secrets';
import { eventBus } from './bus';
import { lambdaVpc } from './vpc';
import { feedbackEscalationSweepDeadLetter } from './feedbackEscalationSweepDeadLetter';
import { appFilesBucket } from './buckets';
import { mailBodyEnvironment, mailBodyPutPermission } from './mailBodyOffload';
import { appUrlForLambdaEnv } from './router';

// Feedback escalation sweep - gives recent unowned New feedback an owner and sends each escalation
// step (remind owner, ping team, send to triage) once. VPC because it reads the feedback collection.
// The DLQ alarm lives in infra/dlqAlarms.ts.
const feedbackEscalationSweep =
  runsScheduledJobs && feedbackEscalationSweepDeadLetter
    ? new sst.aws.Cron('feedbackEscalationSweep', {
        schedule: 'rate(1 hour)',
        function: {
          vpc: lambdaVpc,
          handler: 'apps/workers/src/cron/feedbackEscalationSweep.handler',
          runtime: 'nodejs24.x',
          timeout: '5 minutes',
          // The next run is the retry; Lambda's async retries would only delay the dead-letter message.
          retries: 0,
          // eventBus: owner notices are queued as email.send events.
          link: [...allSecrets, eventBus],
          // APP_URL: the "open the report" link in each notice.
          environment: {
            ...DEFAULT_LAMBDA_ENVIRONMENT,
            ...mailBodyEnvironment(appFilesBucket),
            APP_URL: appUrlForLambdaEnv(),
          },
          permissions: [mailBodyPutPermission(appFilesBucket), feedbackEscalationSweepDeadLetter.sendPermission],
          transform: feedbackEscalationSweepDeadLetter.functionTarget,
          logging: { retention: '1 week' },
        },
        transform: { target: { ...feedbackEscalationSweepDeadLetter.ruleTarget.target, input: undefined } },
      })
    : undefined;

if (feedbackEscalationSweep && feedbackEscalationSweepDeadLetter) {
  feedbackEscalationSweepDeadLetter.allowRules([$util.output(feedbackEscalationSweep)]);
}
