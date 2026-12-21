import { z } from 'zod';
import { isTransientStatus, StopRefusedError, type JobKind, type JobStatus } from './types';

/** `<lakeId>.<fileId>`: a member is read under its lake (GET /api/v1/data-lakes/{id}/files/{file_id}). */
const ID_RE = /^([0-9a-f]{24})\.([0-9a-f]{24})$/i;
export const lakeFileId = (lakeId: string, fileId: string) => `${lakeId}.${fileId}`;

/** How long a `lake_file` task lives, in ms: ingest of a large file can take a while, and a stuck one never ends. */
const LAKE_FILE_TASK_TTL_MS = 6 * 60 * 60 * 1000;

const NOT_INGESTED_NOTE =
  'not_ingested: the file has no passages yet. A file with no extractable text stays here; search will not find it.';
const PAUSED_NOTE =
  'paused: ingest of this file is on hold and does not resume on its own. Reprocess the file in Bike4Mind, or ' +
  'resume the lake work there, then wait again.';
const PENDING_NOTES = new Map([
  ['not_ingested', NOT_INGESTED_NOTE],
  ['paused', PAUSED_NOTE],
]);

/** Maps DataLakeFileResponseSchema (@bike4mind/common). `not_ingested`, `indexing` and `paused` stay pending. */
export function lakeFileStatus(body: unknown): JobStatus {
  const file = (body ?? {}) as Record<string, unknown>;
  const status = typeof file.ingestion_status === 'string' ? file.ingestion_status : 'unknown';
  const result = {
    lake_id: String(file.lake_id ?? ''),
    file_id: String(file.file_id ?? ''),
    ingestion_status: status,
    chunk_count: typeof file.chunk_count === 'number' ? file.chunk_count : 0,
    vectorized_chunk_count: typeof file.vectorized_chunk_count === 'number' ? file.vectorized_chunk_count : 0,
  };
  if (status === 'ready') return { state: 'done', result };
  if (status === 'failed') {
    const error = typeof file.error === 'string' && file.error ? file.error : 'Ingesting the file failed.';
    return { state: 'failed', error: `${error} Reprocess the file in Bike4Mind, then add it again.` };
  }
  const note = PENDING_NOTES.get(status);
  return { state: 'pending', result: note ? { ...result, note } : result };
}

export const lakeFileJob: JobKind = {
  kind: 'lake_file',
  idSchema: z.string().regex(ID_RE, 'expected <lake_id>.<file_id>'),
  taskTtlMs: LAKE_FILE_TASK_TTL_MS,

  async poll(id, ctx, signal) {
    const [, lakeId, fileId] = ID_RE.exec(id)!;
    const res = await ctx.transport.call('getDataLakeFile', { params: { id: lakeId, file_id: fileId }, signal });
    if (res.status === 404)
      return { state: 'failed', error: 'The file is not in that lake, or the lake is not visible.', missing: true };
    if (isTransientStatus(res.status)) throw new Error(`lake file lookup returned HTTP ${res.status}`);
    if (res.status !== 200) return { state: 'failed', error: `Lake file lookup was refused with HTTP ${res.status}.` };
    return lakeFileStatus(res.json);
  },

  // Ingest has no cancel route; removing the file from the lake is a different action, not a stop.
  async stop() {
    throw new StopRefusedError('ingesting a lake file cannot be stopped; it ends on its own');
  },
};
