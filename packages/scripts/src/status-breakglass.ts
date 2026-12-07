/**
 * Break-glass status CLI: posts an incident straight to the public snapshot bucket when the admin app
 * is down. The status tick reconciles each entry into StatusIncident through its private journal object.
 *
 *   pnpm --filter @bike4mind/scripts status:breakglass check [--profile p]
 *   pnpm --filter @bike4mind/scripts status:breakglass post --kind incident --status investigating \
 *     --impact major --component chat:major_outage --title "..." --body "..." [--started now] [--dry-run]
 *
 * Env: STATUS_SNAPSHOT_BUCKET, STATUS_PRIVATE_BUCKET, STATUS_SNAPSHOT_REGION. Credentials come from the
 * normal AWS chain (env session token, or a profile with mfa_serial, which prompts for the code).
 */
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { GetObjectCommand, PutObjectCommand, S3ServiceException } from '@aws-sdk/client-s3';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { createS3Client } from '@bike4mind/fab-pipeline';
import {
  EXIT_FAILED,
  EXIT_INVALID,
  PreconditionFailedError,
  isAbsentObject,
  runCheck,
  runPost,
  type BreakGlassStore,
} from './statusBreakglass/commands';
import { iamUserNameFromArn, loopbackS3Endpoint, testActorFromEnv } from './statusBreakglass/identity';

const USAGE =
  'Usage: status:breakglass <check|post> [--dry-run] [--profile name] (see the header of status-breakglass.ts)';

async function promptMfa(serial: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await rl.question(`MFA code for ${serial}: `)).trim();
  } finally {
    rl.close();
  }
}

function s3Store(client: ReturnType<typeof createS3Client>): BreakGlassStore {
  const status = (error: unknown) => (error instanceof S3ServiceException ? error.$metadata.httpStatusCode : undefined);
  return {
    async get(bucket, key) {
      try {
        const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        return { body: (await out.Body?.transformToString()) ?? '', etag: out.ETag ?? '' };
      } catch (error) {
        if (isAbsentObject(key, status(error))) return null;
        throw error;
      }
    },
    async put(bucket, key, body, condition) {
      try {
        await client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: body,
            ContentType: 'application/json',
            CacheControl: 'no-store',
            IfMatch: condition.ifMatch,
            IfNoneMatch: condition.ifNoneMatch,
          })
        );
      } catch (error) {
        // 409 is S3's answer to two conditional writes racing on one key.
        if (status(error) === 412 || status(error) === 409) throw new PreconditionFailedError(key);
        throw error;
      }
    },
  };
}

async function main(): Promise<number> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      'dry-run': { type: 'boolean', default: false },
      profile: { type: 'string' },
      kind: { type: 'string', default: 'incident' },
      status: { type: 'string', default: 'investigating' },
      impact: { type: 'string', default: 'major' },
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
  const { STATUS_SNAPSHOT_BUCKET, STATUS_PRIVATE_BUCKET, STATUS_SNAPSHOT_REGION } = process.env;
  if (!STATUS_SNAPSHOT_BUCKET || !STATUS_PRIVATE_BUCKET || !STATUS_SNAPSHOT_REGION) {
    console.error('Set STATUS_SNAPSHOT_BUCKET, STATUS_PRIVATE_BUCKET and STATUS_SNAPSHOT_REGION');
    return EXIT_INVALID;
  }
  if (command === 'post' && !values.body) {
    console.error('post needs --body');
    return EXIT_INVALID;
  }

  const credentials = defaultProvider({ profile: values.profile, mfaCodeProvider: promptMfa });
  const localEndpoint = loopbackS3Endpoint(process.env);
  let identity = testActorFromEnv(process.env);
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

main().then(
  code => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(EXIT_FAILED);
  }
);
