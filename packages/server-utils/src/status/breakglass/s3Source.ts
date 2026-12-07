import { BREAKGLASS_KEY, JOURNAL_PREFIX, SUMMARY_KEY } from './entryHash';
import type { BreakGlassSource } from './reconcile';

interface S3Like {
  send(command: unknown): Promise<unknown>;
}

export interface S3BreakGlassSourceOptions {
  snapshotBucket: string;
  privateBucket: string;
  region: string;
  /** The account operator journals must come from; resolved from STS when omitted. */
  accountId?: string;
}

const errorName = (error: unknown) => (error as { name?: string } | null)?.name;
const isMissing = (error: unknown) => errorName(error) === 'NoSuchKey' || errorName(error) === 'NotFound';
// The tick holds no s3:ListBucket on the public snapshot bucket, so S3 answers a missing key there with
// 403. Reading it as absent is safe: an unread breakglass.json still shows on the page, unreconciled.
const isMissingUnlisted = (error: unknown) => isMissing(error) || errorName(error) === 'AccessDenied';

/** Reads breakglass.json from the public snapshot bucket and the journal from the private one; lists the journal once. */
export function createS3BreakGlassSource(options: S3BreakGlassSourceOptions, client?: S3Like): BreakGlassSource {
  let clientPromise: Promise<S3Like> | undefined;
  const s3 = () => {
    clientPromise ??= client
      ? Promise.resolve(client)
      : import('@bike4mind/fab-pipeline').then(({ createS3Client }) => createS3Client({ region: options.region }));
    return clientPromise;
  };

  const getText = async (bucket: string, key: string, missing = isMissing): Promise<string | null> => {
    const { GetObjectCommand } = await import('@aws-sdk/client-s3');
    try {
      const out = (await (await s3()).send(new GetObjectCommand({ Bucket: bucket, Key: key }))) as {
        Body?: { transformToString(): Promise<string> };
      };
      return out.Body ? await out.Body.transformToString() : '';
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  };

  let journalKeys: Promise<string[]> | undefined;
  const listJournal = async () => {
    const { ListObjectsV2Command } = await import('@aws-sdk/client-s3');
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const page = (await (
        await s3()
      ).send(
        new ListObjectsV2Command({ Bucket: options.privateBucket, Prefix: JOURNAL_PREFIX, ContinuationToken: token })
      )) as { Contents?: { Key?: string }[]; NextContinuationToken?: string };
      keys.push(...(page.Contents ?? []).flatMap(object => (object.Key ? [object.Key] : [])));
      token = page.NextContinuationToken;
    } while (token);
    return keys;
  };

  let account: Promise<string> | undefined;
  const callerAccount = async () => {
    const { GetCallerIdentityCommand, STSClient } = await import('@aws-sdk/client-sts');
    const { Account } = await new STSClient({ region: options.region }).send(new GetCallerIdentityCommand({}));
    if (!Account) throw new Error('STS returned no account');
    return Account;
  };

  return {
    async readBreakglass() {
      const body = await getText(options.snapshotBucket, BREAKGLASS_KEY, isMissingUnlisted);
      return body === null ? null : { status: 200, body };
    },
    // Read only once breakglass.json exists, and the CLI refuses to write that without summary.json, so a
    // 403 here is a broken grant: it throws and surfaces as a publish warning instead of loosening the clamp.
    readSummary: () => getText(options.snapshotBucket, SUMMARY_KEY),
    accountId() {
      account ??= options.accountId ? Promise.resolve(options.accountId) : callerAccount();
      return account;
    },
    async findJournal(nonce) {
      journalKeys ??= listJournal();
      const matches = (await journalKeys).filter(key => key.endsWith(`-${nonce}.json`));
      const found = await Promise.all(
        matches.map(async key => ({ key, body: await getText(options.privateBucket, key) }))
      );
      return found.flatMap(({ key, body }) => (body === null ? [] : [{ key, body }]));
    },
  };
}
