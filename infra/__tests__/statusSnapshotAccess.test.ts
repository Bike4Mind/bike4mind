// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

const PARTITION = 'aws';

async function load(stage: string, env: Record<string, string | undefined>) {
  vi.resetModules();
  vi.stubGlobal('$app', { name: 'test-app', stage });
  vi.stubGlobal('aws', { getPartitionOutput: () => ({ partition: PARTITION }) });
  vi.stubGlobal('$interpolate', (strings: TemplateStringsArray, ...values: unknown[]) =>
    String.raw({ raw: strings }, ...values)
  );
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  return import('../statusSnapshotAccess');
}

beforeEach(() => {
  for (const key of Object.keys(SITE_ENV)) vi.stubEnv(key, undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('status snapshot access', () => {
  it('is empty when nothing is set, on any stage', async () => {
    for (const stage of ['dev', 'production', 'pr12']) {
      const access = await load(stage, {});
      expect(access.statusSnapshotAccess.environment).toEqual({});
      expect(access.statusSiteWebEnvironment).toEqual({ STATUS_PAGE_URL: '', NEXT_PUBLIC_STATUS_PAGE_URL: '' });
    }
  });

  it('grants the tick only the metric statement when no bucket is set', async () => {
    const access = await load('production', {});
    expect(access.statusSnapshotAccess.tick.map(statement => statement.actions)).toEqual([
      ['cloudwatch:PutMetricData'],
    ]);
  });

  it('grants writes on the data prefix except breakglass.json and external.json, which it only reads', async () => {
    const access = await load('production', SITE_ENV);
    const [metrics, ...rest] = access.statusSnapshotAccess.tick;
    expect(metrics.actions).toEqual(['cloudwatch:PutMetricData']);
    expect(rest).toEqual([
      { actions: ['s3:PutObject', 's3:DeleteObject'], resources: [`arn:${PARTITION}:s3:::snapshots/data/v1/*`] },
      {
        effect: 'deny',
        actions: ['s3:PutObject', 's3:DeleteObject'],
        resources: [`arn:${PARTITION}:s3:::snapshots/data/v1/breakglass.json`],
      },
      {
        effect: 'deny',
        actions: ['s3:PutObject', 's3:DeleteObject'],
        resources: [`arn:${PARTITION}:s3:::snapshots/data/v1/external.json`],
      },
      {
        actions: ['s3:GetObject'],
        resources: [
          `arn:${PARTITION}:s3:::snapshots/data/v1/breakglass.json`,
          `arn:${PARTITION}:s3:::snapshots/data/v1/summary.json`,
          `arn:${PARTITION}:s3:::snapshots/data/v1/external.json`,
        ],
      },
      {
        actions: ['s3:ListBucket'],
        resources: [`arn:${PARTITION}:s3:::private`],
        conditions: [{ test: 'StringLike', variable: 's3:prefix', values: ['breakglass/journal/*'] }],
      },
      { actions: ['s3:GetObject'], resources: [`arn:${PARTITION}:s3:::private/breakglass/journal/*`] },
    ]);
  });

  it('passes the status site env through on production', async () => {
    const access = await load('production', SITE_ENV);
    expect(access.statusSnapshotAccess.environment).toEqual(SITE_ENV);
    expect(access.statusExternalWatchRegion).toBe('us-west-2');
    expect(access.statusSiteWebEnvironment).toEqual({
      STATUS_PAGE_URL: SITE_ENV.STATUS_PAGE_URL,
      NEXT_PUBLIC_STATUS_PAGE_URL: SITE_ENV.STATUS_PAGE_URL,
    });
  });

  it('fails the deploy when a bucket or region is set without the URL', async () => {
    await expect(load('production', { STATUS_SNAPSHOT_BUCKET: 'snapshots' })).rejects.toThrow(
      'require STATUS_PAGE_URL'
    );
    await expect(load('dev', { STATUS_SNAPSHOT_REGION: 'us-east-2' })).rejects.toThrow('require STATUS_PAGE_URL');
  });

  it('fails the deploy when the URL is set without the bucket and region env', async () => {
    await expect(load('production', { STATUS_PAGE_URL: SITE_ENV.STATUS_PAGE_URL })).rejects.toThrow(
      'STATUS_PAGE_URL requires STATUS_SNAPSHOT_BUCKET, STATUS_PRIVATE_BUCKET, STATUS_SNAPSHOT_REGION'
    );
  });

  it('deploys a status site without a watch region, with no watcher and no watch region for the tick', async () => {
    const { STATUS_EXTERNAL_WATCH_REGION: _watchRegion, ...withoutWatch } = SITE_ENV;
    const access = await load('production', { ...SITE_ENV, STATUS_EXTERNAL_WATCH_REGION: ' ' });
    expect(access.statusExternalWatchRegion).toBeUndefined();
    expect(access.statusSnapshotAccess.environment).toEqual(withoutWatch);
  });

  it('fails the deploy when the watch region is set without the URL', async () => {
    await expect(load('dev', { STATUS_EXTERNAL_WATCH_REGION: 'us-west-2' })).rejects.toThrow('require STATUS_PAGE_URL');
  });

  it('exports no watch region without a status site', async () => {
    expect((await load('production', {})).statusExternalWatchRegion).toBeUndefined();
  });

  it('fails the deploy when the URL is not a bare https origin', async () => {
    for (const url of ['https://status.example.com/page', 'http://status.example.com', 'status.example.com']) {
      await expect(load('production', { ...SITE_ENV, STATUS_PAGE_URL: url })).rejects.toThrow('bare https origin');
    }
  });

  it('fails the deploy when the URL is set on a stage outside the status site stages', async () => {
    await expect(load('dev', SITE_ENV)).rejects.toThrow('not one of: production');
    await expect(load('pr12', SITE_ENV)).rejects.toThrow('not one of: production');
  });
});
