import { objectIdSchema } from '../ids';
import { resourceLink } from '../results';
import { isTransientStatus, readJobTimestamps, StopRefusedError, type JobKind, type JobStatus } from './types';

interface UpstreamImageJob {
  id?: unknown;
  state?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
  error?: { code?: unknown; message?: unknown } | null;
  output?: {
    availability?: unknown;
    url?: unknown;
    expires_at?: unknown;
    content_type?: unknown;
    file_id?: unknown;
  } | null;
}

const str = (value: unknown) => (typeof value === 'string' && value ? value : null);

/**
 * Maps a job from GET /api/v1/image-jobs/{id} (imageJob.contract.ts in @bike4mind/common). `pending`, `running`,
 * `storing`, a `pending_scan` output and any state this build does not know stay pending.
 */
export function imageJobStatus(body: unknown): JobStatus {
  const job = (body ?? {}) as UpstreamImageJob;
  switch (job.state) {
    case 'succeeded': {
      const out = job.output ?? {};
      if (out.availability === 'unavailable')
        return { state: 'failed', error: 'The image was blocked by the safety scan or deleted.' };
      const url = str(out.url);
      if (out.availability !== 'ready' || !url) return { state: 'pending' };
      return {
        state: 'done',
        result: {
          image_job_id: String(job.id ?? ''),
          file_id: str(out.file_id),
          url,
          expires_at: str(out.expires_at),
          content_type: str(out.content_type),
        },
      };
    }
    case 'failed':
    case 'blocked': {
      const code = str(job.error?.code);
      const message = str(job.error?.message) ?? `The image job ${job.state}.`;
      return { state: 'failed', error: code ? `${message} (${code})` : message };
    }
    case 'cancelled':
      return { state: 'cancelled' };
    default:
      return { state: 'pending' };
  }
}

// GenerationJobModel.requestCancel only flags the job, and the engine ignores the flag once a render is storing.
export const IMAGE_STOP_NOTE =
  'Cancel requested. A render that is already finishing can still complete and be charged; poll the job with ' +
  'wait_for_job to see the outcome. Stopping it again before the cancel takes effect reports cancelled again.';

export const imageJob: JobKind = {
  kind: 'image_job',
  idSchema: objectIdSchema,
  stopNote: IMAGE_STOP_NOTE,

  links(result) {
    const { url, content_type } = (result ?? {}) as { url?: unknown; content_type?: unknown };
    return typeof url === 'string' && url
      ? [resourceLink(url, 'image', typeof content_type === 'string' ? content_type : undefined)]
      : [];
  },

  async poll(id, ctx, signal) {
    const res = await ctx.transport.call('getImageJob', { params: { id }, signal });
    if (res.status === 404) return { state: 'failed', error: 'Image job not found.', missing: true };
    if (isTransientStatus(res.status)) throw new Error(`image job lookup returned HTTP ${res.status}`);
    if (res.status < 200 || res.status >= 300)
      return { state: 'failed', error: `Image job lookup was refused with HTTP ${res.status}.` };
    const job = (res.json ?? {}) as UpstreamImageJob;
    return { ...imageJobStatus(job), ...readJobTimestamps(job.created_at, job.updated_at) };
  },

  async stop(id, ctx, signal) {
    const res = await ctx.transport.call('cancelImageJob', { params: { id }, signal });
    if (res.status === 404) return false;
    if (res.status === 409)
      throw new StopRefusedError('the image is already rendering; it will finish and its credits will be charged');
    if (res.status < 200 || res.status >= 300) throw new Error(`cancelling the image job returned HTTP ${res.status}`);
    // An accepted cancel only flags the job, so it comes back still pending or running (an async model such as FLUX
    // is cancelled mid-render by the next engine step). A storing, finished or already cancelled job comes back as is.
    const state = (res.json as UpstreamImageJob | undefined)?.state;
    return state === 'pending' || state === 'running';
  },
};
