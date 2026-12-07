import { parseArgs } from 'node:util';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { createS3Client } from '@bike4mind/fab-pipeline';
import { EXIT_FAILED, EXIT_INVALID, runCheck, runPost } from './commands';
import { s3Store } from './s3Store';
import { iamUserNameFromArn, loopbackS3Endpoint, testActorFromEnv } from './identity';

const USAGE =
  'Usage: status:breakglass <check|post> [--dry-run] [--profile name] (see the header of status-breakglass.ts)';

export async function main(
  args: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      'dry-run': { type: 'boolean', default: false },
      profile: { type: 'string' },
      kind: { type: 'string' },
      status: { type: 'string' },
      impact: { type: 'string' },
      component: { type: 'string', multiple: true },
      title: { type: 'string' },
      body: { type: 'string' },
      started: { type: 'string' },
      'scheduled-start': { type: 'string' },
      'scheduled-end': { type: 'string' },
      incident: { type: 'string' },
      ack: { type: 'string', multiple: true },
    },
  });
  const command = positionals[0];
  if (command !== 'check' && command !== 'post') {
    console.error(USAGE);
    return EXIT_INVALID;
  }
  const { STATUS_SNAPSHOT_BUCKET, STATUS_PRIVATE_BUCKET, STATUS_SNAPSHOT_REGION } = env;
  if (!STATUS_SNAPSHOT_BUCKET || !STATUS_PRIVATE_BUCKET || !STATUS_SNAPSHOT_REGION) {
    console.error('Set STATUS_SNAPSHOT_BUCKET, STATUS_PRIVATE_BUCKET and STATUS_SNAPSHOT_REGION');
    return EXIT_INVALID;
  }
  if (command === 'post' && !values.body) {
    console.error('post needs --body');
    return EXIT_INVALID;
  }

  const credentials = defaultProvider({ profile: values.profile });
  const localEndpoint = loopbackS3Endpoint(env);
  let identity = testActorFromEnv(env);
  if (!identity) {
    const sts = new STSClient({ region: STATUS_SNAPSHOT_REGION, credentials });
    const { Arn } = await sts.send(new GetCallerIdentityCommand({}));
    const iamUserName = Arn ? iamUserNameFromArn(Arn) : null;
    if (!Arn || !iamUserName) {
      console.error(`Break-glass needs IAM user credentials; the caller is ${Arn ?? 'unknown'}`);
      return EXIT_FAILED;
    }
    identity = { actorId: Arn, iamUserName };
  }
  const s3Config = localEndpoint ? { endpoint: localEndpoint, forcePathStyle: true } : {};
  const context = {
    store: s3Store(createS3Client({ region: STATUS_SNAPSHOT_REGION, credentials, ...s3Config })),
    snapshotBucket: STATUS_SNAPSHOT_BUCKET,
    privateBucket: STATUS_PRIVATE_BUCKET,
    identity,
    now: () => Date.now(),
    log: (line: string) => console.log(line),
  };
  if (command === 'check') return runCheck(context);
  return runPost(
    {
      kind: values.kind,
      status: values.status,
      impact: values.impact,
      body: values.body ?? '',
      title: values.title,
      components: values.component,
      startedAt: values.started,
      scheduledStartAt: values['scheduled-start'],
      scheduledEndAt: values['scheduled-end'],
      incidentId: values.incident,
      acknowledged: values.ack,
    },
    values['dry-run'],
    context
  );
}
