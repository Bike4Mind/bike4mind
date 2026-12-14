import { dlqTriageRoleNames } from './dlqTriagePermissions';
import { web } from './web';

interface ReportedConsumer {
  nodes: { function: { arn: $util.Input<string> } };
}

const contributedConsumerArns: $util.Input<string>[] = [];

// web.ts and dlqTriageFunctionLogs.ts build their grant before a package's contributeInfra runs, so a
// subscriber a package creates is reported here and granted separately once every package has run.
export function registerDlqConsumer(subscription: ReportedConsumer | undefined): void {
  if (subscription) contributedConsumerArns.push(subscription.nodes.function.arn);
}

export function grantContributedConsumerLogs(): void {
  if (!contributedConsumerArns.length) return;
  const policy = new aws.iam.Policy('ContributedDlqConsumerLogsPolicy', {
    policy: aws.iam.getPolicyDocumentOutput({
      statements: [{ actions: ['lambda:GetFunctionConfiguration'], resources: contributedConsumerArns }],
    }).json,
  });
  const roles = [...(web.nodes.server ? [web.nodes.server.nodes.role.name] : []), ...dlqTriageRoleNames];
  roles.forEach((role, index) => {
    new aws.iam.RolePolicyAttachment(`ContributedDlqConsumerLogsAttachment${index}`, {
      role,
      policyArn: policy.arn,
    });
  });
}
