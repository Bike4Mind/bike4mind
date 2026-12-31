import { agentContinuationQueueSubscription, agentExecutor } from './agentExecutor';
import {
  callableFunctionDataBrowserReaderRoleName,
  callableFunctionDataBucket,
  callableFunctionDataPublicAccessBlock,
} from './callableFunctionData';
import {
  callableFunctionDataBrowserReaderPolicy,
  callableFunctionDataBrowserReaderTrustPolicy,
  callableFunctionDataBucketPolicy,
} from './callableFunctionNetwork';
import { callableFunctionDataEndpointId } from './callableFunctionRuntime';
import { chatCompletion } from './chatCompletion';
import { accountDeletionSweep } from './cron';
import { accountErasureQueueSubscription, callableFunctionCallQueueSubscription } from './queues';
import { web } from './web';

// Separate from the bucket so the policy can name the roles that sign the runtime's read links, the web API function's
// and each holder of callableFunctionDataForCallRunners, and the roles that purge an account's data: the
// account-erasure worker's and, where it runs, the deletion sweep's.
// No server role under `sst dev`, so no policy there.
if (web.nodes.server && callableFunctionDataBucket && callableFunctionDataPublicAccessBlock) {
  // Signs the owner's browser links, the only signed links the bucket honors outside the runtime's endpoint.
  const browserReader = new aws.iam.Role('CallableFunctionDataBrowserReader', {
    name: callableFunctionDataBrowserReaderRoleName,
    assumeRolePolicy: web.nodes.server.nodes.role.arn.apply(arn =>
      JSON.stringify(callableFunctionDataBrowserReaderTrustPolicy(arn))
    ),
  });
  new aws.iam.RolePolicy('CallableFunctionDataBrowserReaderPolicy', {
    role: browserReader.name,
    policy: callableFunctionDataBucket.arn.apply(arn => JSON.stringify(callableFunctionDataBrowserReaderPolicy(arn))),
  });
  const names = $util.all([
    callableFunctionDataBucket.arn,
    web.nodes.server.nodes.role.arn,
    browserReader.arn,
    $util.all([
      callableFunctionCallQueueSubscription?.nodes.function.nodes.role.arn ?? '',
      chatCompletion.nodes.taskRole.arn,
      agentExecutor.nodes.role.arn,
      agentContinuationQueueSubscription.nodes.function.nodes.role.arn,
    ]),
    $util.all([
      accountErasureQueueSubscription.nodes.function.nodes.role.arn,
      accountDeletionSweep?.nodes.function.nodes.role.arn ?? '',
    ]),
    callableFunctionDataEndpointId ?? '',
  ]);
  new aws.s3.BucketPolicy(
    'CallableFunctionDataPolicy',
    {
      bucket: callableFunctionDataBucket.bucket,
      policy: names.apply(
        ([bucketArn, dispatcherRoleArn, browserReaderRoleArn, callRunnerRoleArns, eraserRoleArns, endpointId]) =>
          JSON.stringify(
            callableFunctionDataBucketPolicy({
              bucketArn,
              dispatcherRoleArn,
              browserReaderRoleArn,
              callRunnerRoleArns,
              eraserRoleArns,
              endpointId,
            })
          )
      ),
    },
    { dependsOn: [callableFunctionDataPublicAccessBlock] }
  );
}
