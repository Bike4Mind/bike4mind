import { describe, expect, it } from 'vitest';
import { createS3BreakGlassSource } from './s3Source';

const denied = () => Object.assign(new Error('Access Denied'), { name: 'AccessDenied' });

function source(fail: (input: { Bucket?: string; Key?: string }) => Error | null) {
  const client = {
    async send(command: unknown) {
      const input = (command as { input: { Bucket?: string; Key?: string } }).input;
      const error = fail(input);
      if (error) throw error;
      if (input.Key === undefined) return { Contents: [{ Key: 'breakglass/journal/alice/20260310T115500Z-n1.json' }] };
      return { Body: { transformToString: async () => '{}' } };
    },
  };
  return createS3BreakGlassSource(
    { snapshotBucket: 'snap', privateBucket: 'priv', region: 'us-east-1', accountId: 'acct' },
    client
  );
}

describe('createS3BreakGlassSource', () => {
  it('reads a 403 on the unlisted breakglass.json as a missing file', async () => {
    const bucket = source(input => (input.Bucket === 'snap' ? denied() : null));
    expect(await bucket.readBreakglass()).toBeNull();
  });

  it('keeps a 403 on summary.json an error, since reconcile reads it only when breakglass.json exists', async () => {
    const bucket = source(input => (input.Bucket === 'snap' ? denied() : null));
    await expect(bucket.readSummary()).rejects.toThrow('Access Denied');
  });

  it('keeps a 403 in the private bucket, which the tick can list, an error', async () => {
    const bucket = source(input => (input.Bucket === 'priv' && input.Key ? denied() : null));
    await expect(bucket.findJournal('n1')).rejects.toThrow('Access Denied');
  });

  it('reads a missing journal object as absent', async () => {
    const missing = Object.assign(new Error('gone'), { name: 'NoSuchKey' });
    const bucket = source(input => (input.Bucket === 'priv' && input.Key ? missing : null));
    expect(await bucket.findJournal('n1')).toEqual([]);
  });

  it('reads a missing summary.json as null', async () => {
    const missing = Object.assign(new Error('gone'), { name: 'NotFound' });
    expect(await source(input => (input.Key?.endsWith('summary.json') ? missing : null)).readSummary()).toBeNull();
  });

  it('lists every page of the journal prefix', async () => {
    const pages: Record<string, { Contents: { Key: string }[]; NextContinuationToken?: string }> = {
      first: {
        Contents: [{ Key: 'breakglass/journal/alice/20260310T115500Z-n1.json' }],
        NextContinuationToken: 'second',
      },
      second: { Contents: [{ Key: 'breakglass/journal/bob/20260310T115600Z-n2.json' }] },
    };
    const client = {
      async send(command: unknown) {
        const input = (command as { input: { Key?: string; ContinuationToken?: string } }).input;
        if (input.Key === undefined) return pages[input.ContinuationToken ?? 'first'];
        return { Body: { transformToString: async () => '{}' } };
      },
    };
    const bucket = createS3BreakGlassSource(
      { snapshotBucket: 'snap', privateBucket: 'priv', region: 'us-east-1', accountId: 'acct' },
      client
    );
    expect((await bucket.findJournal('n2')).map(found => found.key)).toEqual([
      'breakglass/journal/bob/20260310T115600Z-n2.json',
    ]);
  });

  it('uses the configured account without calling STS', async () => {
    expect(await source(() => null).accountId()).toBe('acct');
  });
});
