import { PublicExternalSchema, STATUS_SCHEMA_VERSION, type PublicExternal } from '@bike4mind/common/status';
import { SNAPSHOT_KEY_PREFIX } from './publish/s3Publisher';

// Read back by the tick (environment.ts) and the public page (merge.ts); both treat it as stale after 180 s.
export const EXTERNAL_KEY = `${SNAPSHOT_KEY_PREFIX}external.json`;
export const EXTERNAL_HEALTH_PATH = '/api/health';
// Worst case two attempts plus the delay is 18 s, leaving room for cold start and two S3 calls in the Lambda's
// timeout (infra/statusExternalWatch.ts): a run that times out writes nothing, so an outage would read stale.
const ATTEMPT_TIMEOUT_MS = 8_000;
const RETRY_DELAY_MS = 2_000;

export interface ExternalWatchStore {
  /** The previous file's raw body, or null when there is none. */
  read(): Promise<string | null>;
  write(body: string): Promise<void>;
}

export interface ExternalWatchOptions {
  /** The public app address (APP_URL), never an internal one: the point is to reach it the way a user does. */
  appUrl: string;
  store: ExternalWatchStore;
  fetch?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export function externalWatchTarget(appUrl: string): string {
  const base = appUrl.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//.test(base)) throw new Error('externalWatch needs an absolute http(s) APP_URL');
  return `${base}${EXTERNAL_HEALTH_PATH}`;
}

async function attempt(target: string, fetchImpl: typeof fetch, timeoutMs: number): Promise<boolean> {
  try {
    // A redirect is not the health route answering, so a 3xx reads as down rather than following it.
    const response = await fetchImpl(target, {
      signal: AbortSignal.timeout(timeoutMs),
      cache: 'no-store',
      redirect: 'manual',
    });
    await response.body?.cancel().catch(() => undefined);
    return response.ok;
  } catch {
    return false;
  }
}

function previousFile(raw: string | null): { seq: number; state: string; since: string } | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const { seq, state, since } = parsed as Record<string, unknown>;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return null;
    if (typeof state !== 'string' || typeof since !== 'string' || !Number.isFinite(Date.parse(since))) return null;
    return { seq, state, since };
  } catch {
    return null;
  }
}

/** One check: GET the health route (one retry), then write the next external.json. A failed write throws. */
export async function runExternalWatch(options: ExternalWatchOptions): Promise<PublicExternal> {
  const target = externalWatchTarget(options.appUrl);
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? ATTEMPT_TIMEOUT_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));

  let up = await attempt(target, fetchImpl, timeoutMs);
  if (!up) {
    await sleep(options.retryDelayMs ?? RETRY_DELAY_MS);
    up = await attempt(target, fetchImpl, timeoutMs);
  }

  const now = (options.now ?? (() => new Date()))().toISOString();
  const state = up ? 'up' : 'down';
  const previous = previousFile(await options.store.read());
  const file = PublicExternalSchema.parse({
    schemaVersion: STATUS_SCHEMA_VERSION,
    seq: previous ? previous.seq + 1 : 1,
    state,
    since: previous?.state === state ? previous.since : now,
    checkedAt: now,
  });
  await options.store.write(JSON.stringify(file));
  return file;
}

interface S3Like {
  send(command: unknown): Promise<unknown>;
}

const errorName = (error: unknown) => (error as { name?: string } | null)?.name;
const isMissing = (error: unknown) => errorName(error) === 'NoSuchKey' || errorName(error) === 'NotFound';

/**
 * Reads and writes only EXTERNAL_KEY; the watcher's IAM grant is scoped to that one key. The watcher holds
 * s3:ListBucket on it, so a missing file is a 404 and a 403 (broken grant) fails the run instead of restarting seq
 * at 1. `unlisted` is for a reader without ListBucket (the tick), to which S3 answers a missing key with 403.
 */
export function createS3ExternalStore(
  options: { bucket: string; region: string; unlisted?: boolean },
  client?: S3Like
): ExternalWatchStore {
  let clientPromise: Promise<S3Like> | undefined;
  const s3 = () => {
    clientPromise ??= client
      ? Promise.resolve(client)
      : import('@bike4mind/fab-pipeline').then(({ createS3Client }) => createS3Client({ region: options.region }));
    return clientPromise;
  };

  return {
    async read() {
      const { GetObjectCommand } = await import('@aws-sdk/client-s3');
      try {
        const out = (await (await s3()).send(new GetObjectCommand({ Bucket: options.bucket, Key: EXTERNAL_KEY }))) as {
          Body?: { transformToString(): Promise<string> };
        };
        return out.Body ? await out.Body.transformToString() : null;
      } catch (error) {
        if (isMissing(error) || (options.unlisted && errorName(error) === 'AccessDenied')) return null;
        throw error;
      }
    },
    async write(body) {
      const { PutObjectCommand } = await import('@aws-sdk/client-s3');
      await (
        await s3()
      ).send(
        new PutObjectCommand({
          Bucket: options.bucket,
          Key: EXTERNAL_KEY,
          Body: body,
          ContentType: 'application/json',
          CacheControl: 'public, max-age=15',
        })
      );
    },
  };
}
