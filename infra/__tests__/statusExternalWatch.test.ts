// @vitest-environment node
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel: string) => readFileSync(path.join(REPO_ROOT, rel), 'utf8');

const sst = vi.hoisted(() => ({
  cron: vi.fn(function (_name: string, _args: Record<string, unknown>, _opts?: unknown) {}),
  queue: vi.fn(function (this: { arn: string }, name: string, _args?: unknown, _opts?: unknown) {
    this.arn = `${name}-arn`;
  }),
  provider: vi.fn(function (this: { region: string }, _name: string, args: { region: string }) {
    this.region = args.region;
  }),
  regionCheck: [] as ((region: string) => string)[],
  checkedRegion: { output: 'checked-watch-region' },
}));

vi.mock('../constants', () => ({ DEFAULT_LAMBDA_ENVIRONMENT: { SEED_STAGE_NAME: 'production' } }));
vi.mock('../router', () => ({ appUrlForLambdaEnv: () => 'https://app.example.com' }));
vi.mock('@bike4mind/infra', async () => ({
  ...(await import('../../b4m-core/infra/src/stageGating')),
  ...(await import('../../b4m-core/infra/src/statusPageMetricSpecs')),
}));

const SITE_ENV = {
  STATUS_PAGE_URL: 'https://status.example.com',
  STATUS_SNAPSHOT_BUCKET: 'snapshots',
  STATUS_PRIVATE_BUCKET: 'private',
  STATUS_SNAPSHOT_REGION: 'us-east-2',
  STATUS_EXTERNAL_WATCH_REGION: 'us-west-2',
};

async function load(stage: string, env: Record<string, string | undefined>) {
  vi.resetModules();
  vi.stubGlobal('$app', { name: 'test-app', stage });
  vi.stubGlobal('sst', { aws: { Cron: sst.cron, Queue: sst.queue } });
  vi.stubGlobal('aws', {
    Provider: sst.provider,
    getPartitionOutput: () => ({ partition: 'aws' }),
    getRegionOutput: () => ({
      name: {
        apply: (fn: (region: string) => string) => {
          sst.regionCheck.push(fn);
          return sst.checkedRegion;
        },
      },
    }),
  });
  vi.stubGlobal('$interpolate', (strings: TemplateStringsArray, ...values: unknown[]) =>
    String.raw({ raw: strings }, ...values)
  );
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  return import('../statusExternalWatch');
}

type CronArgs = {
  enabled: boolean;
  schedule: string;
  function: Record<string, unknown> & {
    permissions: { actions: string[]; resources: string[] }[];
    environment: Record<string, string>;
  };
};
const cronArgs = () => sst.cron.mock.calls[0][1] as CronArgs;

beforeEach(() => {
  vi.clearAllMocks();
  sst.regionCheck.length = 0;
  for (const key of ['STATUS_PAGE_ENABLED', ...Object.keys(SITE_ENV)]) vi.stubEnv(key, undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const SNAPSHOTS_ARN = ['arn', 'aws', 's3', '', '', 'snapshots'].join(':');

describe('status external watch infra', () => {
  it('creates nothing without a status site, whatever the stage', async () => {
    for (const stage of ['dev', 'production', 'pr12']) {
      expect((await load(stage, { STATUS_PAGE_ENABLED: 'true' })).statusExternalWatch).toBeUndefined();
    }
    expect(sst.cron).not.toHaveBeenCalled();
    expect(sst.queue).not.toHaveBeenCalled();
    expect(sst.provider).not.toHaveBeenCalled();
  });

  it('creates nothing on a status site with no watch region', async () => {
    const { statusExternalWatch } = await load('production', { ...SITE_ENV, STATUS_EXTERNAL_WATCH_REGION: undefined });
    expect(statusExternalWatch).toBeUndefined();
    expect(sst.cron).not.toHaveBeenCalled();
  });

  it('puts the cron, its function and its DLQ on a provider in the watch region', async () => {
    await load('production', { ...SITE_ENV, STATUS_PAGE_ENABLED: 'true' });
    expect(sst.provider).toHaveBeenCalledWith('statusExternalWatch', { region: sst.checkedRegion });
    expect(sst.regionCheck[0]('us-east-2')).toBe('us-west-2');
    const provider = sst.provider.mock.instances[0];
    expect(sst.cron.mock.calls[0][0]).toBe('statusExternalWatch');
    expect(sst.cron.mock.calls[0][2]).toEqual({ provider });
    expect(sst.queue.mock.calls[0][0]).toBe('statusExternalWatchDLQ');
    expect(sst.queue.mock.calls[0][2]).toEqual({ provider });
  });

  it('runs outside the VPC with no linked resources, every minute, behind the status page flag', async () => {
    await load('production', { ...SITE_ENV, STATUS_PAGE_ENABLED: 'true' });
    const args = cronArgs();
    expect(args).toMatchObject({ schedule: 'rate(1 minute)', enabled: true });
    expect(args.function).toMatchObject({
      handler: 'apps/workers/src/cron/statusExternalWatch.handler',
      retries: 0,
      timeout: '45 seconds',
      transform: {
        function: { deadLetterConfig: { targetArn: 'statusExternalWatchDLQ-arn' } },
        eventInvokeConfig: { maximumEventAgeInSeconds: 60 },
      },
    });
    expect(args.function).not.toHaveProperty('vpc');
    expect(args.function).not.toHaveProperty('link');

    await load('production', { ...SITE_ENV, STATUS_PAGE_ENABLED: undefined });
    expect(sst.cron.mock.calls[1][1]).toMatchObject({ enabled: false });
  });

  it('grants S3 access to external.json only, and passes only the public app address and the bucket', async () => {
    await load('production', SITE_ENV);
    const { permissions, environment } = cronArgs().function;
    expect(permissions).toEqual([
      { actions: ['sqs:SendMessage'], resources: ['statusExternalWatchDLQ-arn'] },
      { actions: ['s3:GetObject', 's3:PutObject'], resources: [`${SNAPSHOTS_ARN}/data/v1/external.json`] },
      {
        actions: ['s3:ListBucket'],
        resources: [SNAPSHOTS_ARN],
        conditions: [{ test: 'StringEquals', variable: 's3:prefix', values: ['data/v1/external.json'] }],
      },
    ]);
    expect(environment).toEqual({
      SEED_STAGE_NAME: 'production',
      APP_URL: 'https://app.example.com',
      STATUS_SNAPSHOT_BUCKET: 'snapshots',
      STATUS_SNAPSHOT_REGION: 'us-east-2',
    });
  });

  it('fails the deploy when the watch region is the app region', async () => {
    await load('production', SITE_ENV);
    expect(sst.regionCheck).toHaveLength(1);
    expect(() => sst.regionCheck[0]('us-west-2')).toThrow('must differ from the app region (us-west-2)');
    expect(() => sst.regionCheck[0]('us-east-2')).not.toThrow();
    // The provider takes the checked Output, so a throw there fails the resources built on it.
    expect(sst.provider).toHaveBeenCalledWith('statusExternalWatch', { region: sst.checkedRegion });
  });

  it('keeps the handler free of the database, secrets and the internal app address', () => {
    const handler = read('apps/workers/src/cron/statusExternalWatch.ts');
    const core = read('packages/server-utils/src/status/externalWatch.ts');
    const shared = read('packages/server-utils/src/status/s3Client.ts');
    for (const source of [handler, core, shared]) {
      expect(source).not.toMatch(/@bike4mind\/database|connectDB|mongoose|from 'sst'|APP_INTERNAL_URL/);
    }
  });

  it('matches the key the watcher writes', () => {
    expect(read('packages/server-utils/src/status/externalWatch.ts')).toContain(
      'EXTERNAL_KEY = `${SNAPSHOT_KEY_PREFIX}external.json`'
    );
    expect(read('packages/server-utils/src/status/publish/s3Publisher.ts')).toContain(
      "SNAPSHOT_KEY_PREFIX = 'data/v1/'"
    );
  });
});
