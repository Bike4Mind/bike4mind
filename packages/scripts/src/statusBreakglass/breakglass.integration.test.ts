import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { CreateBucketCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { createS3Client } from '@bike4mind/fab-pipeline';
import { mergeStatusSources, parseSourceFile, type PublicBreakglass } from '@bike4mind/common/status';
import { StatusBreakGlassQuarantine, StatusComponent, StatusIncident } from '@bike4mind/database';
import { reconcileBreakGlass } from '@bike4mind/server-utils/status/breakglass/reconcile';
import { createS3BreakGlassSource } from '@bike4mind/server-utils/status/breakglass/s3Source';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../database/src/__test__/createMongoServer';
import { PreconditionFailedError } from './commands';
import { s3Store } from './s3Store';
import { makeSummary } from './__fixtures__/summary';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const ACCOUNT_ID = '0'.repeat(12);
const ARN = ['arn', 'aws'].join(':');
const endpoint = process.env.STATUS_E2E_S3_ENDPOINT;
const accessKeyId = process.env.STATUS_E2E_S3_ACCESS_KEY_ID;
const secretAccessKey = process.env.STATUS_E2E_S3_SECRET_ACCESS_KEY;
const REGION = 'us-east-1';
const pkgRoot = path.resolve(__dirname, '../..');
const run = randomUUID().slice(0, 8);
let snapshotBucket = '';
let privateBucket = '';
let bucketCount = 0;
const arn = (user: string) => `${ARN}:iam::${ACCOUNT_ID}:user/${user}`;
const plus8 = (ms: number) => `${new Date(ms + 8 * 3_600_000).toISOString().slice(0, 19)}+08:00`;
const isoZ = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`;

function cli(args: string[], { actor = 'alice', tz = 'UTC' } = {}) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TZ: tz,
    AWS_ENDPOINT_URL_S3: endpoint,
    AWS_ACCESS_KEY_ID: accessKeyId,
    AWS_SECRET_ACCESS_KEY: secretAccessKey,
    AWS_REGION: REGION,
    STATUS_SNAPSHOT_BUCKET: snapshotBucket,
    STATUS_PRIVATE_BUCKET: privateBucket,
    STATUS_SNAPSHOT_REGION: REGION,
    STATUS_BREAKGLASS_TEST_ACTOR: arn(actor),
  };
  delete env.AWS_PROFILE;
  delete env.AWS_SESSION_TOKEN;
  const result = spawnSync(path.join(pkgRoot, 'node_modules/.bin/tsx'), ['src/status-breakglass.ts', ...args], {
    cwd: pkgRoot,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

const post = (title: string, started: string, extra: string[] = []) => [
  'post',
  '--kind',
  'incident',
  '--status',
  'investigating',
  '--impact',
  'major',
  '--component',
  'chat:major_outage',
  '--title',
  title,
  '--body',
  'We are looking into failed chat replies.',
  '--started',
  started,
  ...extra,
];

// Needs a disposable MinIO; CI starts one in the scripts leg (see .github/workflows/ci.yml).
describe.skipIf(!endpoint)('break-glass CLI, reconcile and merge against object storage', () => {
  let s3: ReturnType<typeof createS3Client>;
  let database: Awaited<ReturnType<typeof createMongoServer>>;
  const summary = makeSummary(Date.now());

  const read = async (bucket: string, key: string) => {
    const out = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    return { body: (await out.Body?.transformToString()) ?? '', etag: out.ETag };
  };
  const journalKeys = async () =>
    ((await s3.send(new ListObjectsV2Command({ Bucket: privateBucket, Prefix: 'breakglass/journal/' }))).Contents ?? [])
      .map(object => object.Key ?? '')
      .sort();
  const breakglass = async () =>
    JSON.parse((await read(snapshotBucket, 'data/v1/breakglass.json')).body) as PublicBreakglass;
  const writeBreakglass = (value: PublicBreakglass) =>
    s3.send(
      new PutObjectCommand({ Bucket: snapshotBucket, Key: 'data/v1/breakglass.json', Body: JSON.stringify(value) })
    );
  const merged = async (appliedSeq: number) => {
    const S = parseSourceFile('summary', {
      status: 200,
      body: JSON.stringify({ ...summary, breakglassAppliedSeq: appliedSeq }),
    });
    const B = parseSourceFile('breakglass', {
      status: 200,
      body: (await read(snapshotBucket, 'data/v1/breakglass.json')).body,
    });
    return mergeStatusSources(S.ok ? S.data : null, B.ok ? B.data : null, null, Date.now());
  };

  beforeAll(async () => {
    if (!endpoint || !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(endpoint)) {
      throw new Error('Disposable loopback S3 required');
    }
    if (!accessKeyId || !secretAccessKey)
      throw new Error('Set STATUS_E2E_S3_ACCESS_KEY_ID and STATUS_E2E_S3_SECRET_ACCESS_KEY');
    s3 = createS3Client({
      endpoint,
      forcePathStyle: true,
      region: REGION,
      credentials: { accessKeyId, secretAccessKey },
    });
    database = await createMongoServer();
    await mongoose.connect(database.getUri(), { autoIndex: false });
    await StatusComponent.create({
      key: 'chat-key',
      publicSlug: 'chat',
      source: 'core',
      name: 'Chat',
      group: 'platform',
      order: 100,
      visibility: 'public',
      monitoring: 'manual',
      externallyMonitored: false,
      probeKeys: [],
    });
  }, MONGO_TEST_TIMEOUT_MS);

  // Fresh buckets per test so no test reads another's journal or breakglass state.
  beforeEach(async () => {
    bucketCount += 1;
    snapshotBucket = `status-e2e-snapshot-${run}-${bucketCount}`;
    privateBucket = `status-e2e-private-${run}-${bucketCount}`;
    await s3.send(new CreateBucketCommand({ Bucket: snapshotBucket }));
    await s3.send(new CreateBucketCommand({ Bucket: privateBucket }));
    await s3.send(
      new PutObjectCommand({ Bucket: snapshotBucket, Key: 'data/v1/summary.json', Body: JSON.stringify(summary) })
    );
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await database?.stop();
  });

  it('check and --dry-run write nothing, and a dry run still refuses policy and clamp violations', async () => {
    expect(cli(['check']).status).toBe(0);
    expect(await journalKeys()).toEqual([]);

    const dry = cli(post('Chat is down', isoZ(Date.now() - 120_000), ['--dry-run']));
    expect(dry.status).toBe(0);
    expect(await journalKeys()).toEqual([]);
    await expect(read(snapshotBucket, 'data/v1/breakglass.json')).rejects.toMatchObject({ name: 'NoSuchKey' });

    const tooLong = cli(post('Chat is down', 'now', ['--dry-run', '--body', 'x'.repeat(4_001)]));
    expect(tooLong.status).toBe(2);
    expect(tooLong.out).toMatch(/Text is 4001 characters/);
    const backdated = cli(post('Chat is down', isoZ(Date.now() - 2 * 86_400_000), ['--dry-run']));
    expect(backdated.status).toBe(2);
    expect(backdated.out).toMatch(/startedAt is outside/);
    expect(await journalKeys()).toEqual([]);
  });

  it('refuses a naive time, naming the accepted forms', () => {
    const naive = cli(post('Chat is down', isoZ(Date.now()).slice(0, 19)));
    expect(naive.status).not.toBe(0);
    expect(naive.out).toMatch(/now/);
    expect(naive.out).toMatch(/Z/);
  });

  it('posts with an offset, Z and now, per operator, and stores the same UTC from any shell zone', async () => {
    const started = plus8(Date.now() - 120_000);
    const newYork = cli(post('Chat is down (NY)', started), { tz: 'America/New_York' });
    const manila = cli(post('Chat is down (PH)', started), { actor: 'bob', tz: 'Asia/Manila' });
    expect(newYork.status).toBe(0);
    expect(manila.status).toBe(0);
    expect(manila.out).toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z \(local: .*GMT\+8\)/);
    expect(cli(post('Chat is slow', isoZ(Date.now() - 60_000))).status).toBe(0);
    expect(cli(post('Chat replies fail', 'now')).status).toBe(0);

    const entries = (await breakglass()).entries;
    const ny = entries.find(entry => entry.title === 'Chat is down (NY)');
    const ph = entries.find(entry => entry.title === 'Chat is down (PH)');
    expect(ny?.startedAt).toBeDefined();
    expect(ny?.startedAt).toBe(ph?.startedAt);
    expect(entries).toHaveLength(4);

    const keys = await journalKeys();
    expect(keys).toHaveLength(4);
    expect(keys.filter(key => key.startsWith('breakglass/journal/alice/'))).toHaveLength(3);
    expect(keys.filter(key => key.startsWith('breakglass/journal/bob/'))).toHaveLength(1);
  });

  it('reconciles journaled entries, quarantines tampered ones, and the merge stops flagging them', async () => {
    for (const title of ['Chat is down', 'Chat is slow', 'Chat replies fail']) {
      expect(cli(post(title, 'now')).status).toBe(0);
    }
    expect(cli(post('Chat is down (PH)', 'now'), { actor: 'bob' }).status).toBe(0);
    const current = await breakglass();
    const [first, ...rest] = current.entries;
    const tampered = { ...first, title: 'Edited by hand' };
    const orphan = {
      ...rest[0],
      id: 'orphan0001',
      journalNonce: 'unknownJournalNonce0001',
      writtenSeq: current.seq + 1,
    };
    await writeBreakglass({ ...current, seq: current.seq + 1, entries: [tampered, ...rest, orphan] });

    const before = await merged(0);
    expect(before.incidents.filter(incident => incident.unreconciled).length).toBeGreaterThan(0);

    const client = createS3Client({
      endpoint,
      forcePathStyle: true,
      region: REGION,
      credentials: { accessKeyId: accessKeyId!, secretAccessKey: secretAccessKey! },
    });
    const source = createS3BreakGlassSource(
      { snapshotBucket, privateBucket, region: REGION, accountId: ACCOUNT_ID },
      client
    );
    const result = await reconcileBreakGlass({ source, now: new Date(), linkHosts: summary.page.linkHosts });

    expect(result.appliedSeq).toBe(current.seq + 1);
    expect([...result.applied].sort()).toEqual(rest.map(entry => entry.id).sort());
    expect(result.quarantined.map(entry => entry.reason).sort()).toEqual(['hash_mismatch', 'no_journal']);
    const rows = await StatusBreakGlassQuarantine.find({}).lean();
    expect(rows.map(row => row.reason).sort()).toEqual(['hash_mismatch', 'no_journal']);
    for (const entry of rest) {
      const incident = await StatusIncident.findOne({ publicId: entry.id }).lean();
      expect(incident?.breakGlass?.actorIds?.length).toBeGreaterThan(0);
    }
    expect(await StatusIncident.findOne({ publicId: 'orphan0001' }).lean()).toBeNull();

    const after = await merged(result.appliedSeq);
    expect(after.incidents.filter(incident => incident.unreconciled)).toEqual([]);
  });

  it('maps a failed conditional write to a precondition failure through the real store', async () => {
    const store = s3Store(s3);
    const key = 'data/v1/conditional-probe.json';
    await store.put(snapshotBucket, key, '{}', { ifNoneMatch: '*' });
    await expect(store.put(snapshotBucket, key, '{}', { ifNoneMatch: '*' })).rejects.toBeInstanceOf(
      PreconditionFailedError
    );
    await expect(store.put(snapshotBucket, key, '{}', { ifMatch: '"stale"' })).rejects.toBeInstanceOf(
      PreconditionFailedError
    );
    const current = await store.get(snapshotBucket, key);
    await expect(store.put(snapshotBucket, key, '{"n":1}', { ifMatch: current?.etag })).resolves.toBeUndefined();
  });
});
