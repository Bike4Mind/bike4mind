import { ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import type { StatusProbe } from '../registry';
import { FILES_PROBE_PREFIX } from './probeTargets';
import { isAccessDenied, networkErrorClass } from './shared';

export const FILES_DEGRADED_LATENCY_MS = 3_000;

let s3Client: S3Client | undefined;

/** Lists at most one key under the probe prefix: a read the tick's grant allows, which touches no user file. */
export async function listFilesProbePrefix(bucket: string, signal?: AbortSignal): Promise<void> {
  s3Client ??= new S3Client({});
  await s3Client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: FILES_PROBE_PREFIX, MaxKeys: 1 }), {
    abortSignal: signal,
  });
}

export const filesStorageProbe: StatusProbe = {
  key: 'storage.files',
  componentKey: 'files',
  tier: 'public',
  intervalSec: 60,
  hysteresis: { fail: 3, recover: 5 },
  failImpact: 'major',
  async run(ctx) {
    if (!ctx.files) return { outcome: 'skipped', errorClass: 'not_configured' };
    const start = ctx.nowMs();
    try {
      await ctx.files.list(ctx.signal);
      const latencyMs = ctx.nowMs() - start;
      return { outcome: latencyMs > FILES_DEGRADED_LATENCY_MS ? 'degraded' : 'ok', latencyMs };
    } catch (error) {
      if (isAccessDenied(error)) return { outcome: 'skipped', errorClass: 'not_authorized' };
      const errorClass = networkErrorClass(error) === 'timeout' ? 'timeout' : 'storage_error';
      return {
        outcome: 'fail',
        latencyMs: ctx.nowMs() - start,
        errorClass,
        errorDetail: 'The file store could not be read',
      };
    }
  },
};
