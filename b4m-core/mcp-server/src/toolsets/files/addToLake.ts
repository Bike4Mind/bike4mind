import { ApiKeyScope } from '@bike4mind/common';
import { z } from 'zod';
import { MCP_INLINE_CONTENT_MAX_BYTES, WAIT_BUDGET_SECONDS } from '../../context';
import { objectIdSchema } from '../../ids';
import { lakeFileId, lakeFileJob } from '../../jobs/lakeFile';
import { budgetSeconds, pollJobs } from '../../jobs/tools';
import { inlineBudgetMs, settleInline } from '../../refusal';
import { envelope, fail, needsConfirmation } from '../../results';
import { defineTool } from '../../tool';
import { apiError, httpFailure, isScopeRefusal, str } from '../http';

const SCOPE = ApiKeyScope.DATALAKE_WRITE;

const resultSchema = z.object({
  lake_id: z.string(),
  file_id: z.string(),
  ingestion_status: z.string().optional().describe('ready once its passages are searchable.'),
  chunk_count: z.number().optional(),
  vectorized_chunk_count: z.number().optional(),
  note: z.string().optional(),
});

/** Reserves a file and PUTs `bytes` to its presigned URL; returns the file id, or the failure text. */
async function uploadContent(
  ctx: Parameters<typeof addToLake.handler>[1],
  input: { file_name: string; mime_type: string; bytes: Uint8Array }
): Promise<{ fileId: string } | { error: string }> {
  const res = await ctx.transport.call('createFileUpload', {
    body: { file_name: input.file_name, mime_type: input.mime_type, file_size: input.bytes.byteLength },
    signal: ctx.signal,
  });
  if (res.status !== 201 && res.status !== 200)
    return { error: httpFailure(res, 'Reserving the upload', ApiKeyScope.WRITE_FILES) };
  const body = (res.json ?? {}) as Record<string, unknown>;
  const fileId = str(body.id);
  const retry = `The file ${fileId} was reserved but its bytes did not upload; upload it with upload_file instead.`;
  try {
    // The URL is create-only (createPresignedUpload.ts): storage refuses a PUT without If-None-Match.
    const put = await ctx.blobs.put(
      str(body.upload_url),
      { headers: { 'Content-Type': input.mime_type, 'If-None-Match': '*' }, body: input.bytes },
      ctx.signal
    );
    if (put.status < 200 || put.status >= 300) return { error: `${retry} (HTTP ${put.status})` };
  } catch (error) {
    return { error: `${retry} (${error instanceof Error ? error.message : String(error)})` };
  }
  return { fileId };
}

export const addToLake = defineTool({
  name: 'add_to_lake',
  title: 'Add a file to a data lake',
  description:
    'Adds a file to a data lake you own: an existing file_id, or inline content uploaded first (needs files:write). ' +
    'Adding to a lake others can read returns needs_confirmation until the owner approves at confirm_url. Waits up ' +
    'to wait_seconds for ingest; a file still ingesting comes back as a lake_file job for wait_for_job.',
  toolset: 'files',
  scope: SCOPE,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: {
    lake_id: objectIdSchema.describe('A lake id from list_lakes.'),
    file_id: objectIdSchema.optional().describe('A file you uploaded. Omit to send content instead.'),
    content: z.string().min(1).optional().describe(`At most ${MCP_INLINE_CONTENT_MAX_BYTES} bytes once decoded.`),
    file_name: z.string().min(1).max(255).optional().describe('With content: name with extension, e.g. notes.md.'),
    mime_type: z.string().min(1).max(255).optional().describe('With content: e.g. text/markdown.'),
    encoding: z.enum(['utf8', 'base64']).default('utf8').describe('How content is encoded.'),
    wait_seconds: z.number().int().min(0).max(WAIT_BUDGET_SECONDS.stdio).default(20),
  },
  outputSchema: envelope(resultSchema),
  async handler({ lake_id, file_id, content, file_name, mime_type, encoding, wait_seconds }, ctx) {
    const startedAt = Date.now();
    if ((file_id === undefined) === (content === undefined)) return fail('Pass exactly one of file_id or content.');
    let fileId = file_id;
    if (content !== undefined) {
      if (!file_name || !mime_type) return fail('content needs file_name and mime_type.');
      if (ctx.scopes !== 'all' && !ctx.scopes.includes(ApiKeyScope.WRITE_FILES))
        return fail('Uploading content needs a key with files:write. Pass the file_id of an uploaded file instead.');
      const bytes =
        encoding === 'base64' ? new Uint8Array(Buffer.from(content, 'base64')) : new TextEncoder().encode(content);
      if (bytes.byteLength === 0) return fail('content decodes to no bytes.');
      if (bytes.byteLength > MCP_INLINE_CONTENT_MAX_BYTES)
        return fail(
          `content is over ${MCP_INLINE_CONTENT_MAX_BYTES} bytes. Upload it with upload_file, then pass file_id.`
        );
      const uploaded = await uploadContent(ctx, { file_name, mime_type, bytes });
      if ('error' in uploaded) return fail(uploaded.error);
      fileId = uploaded.fileId;
    }
    const id = fileId!;

    const res = await ctx.transport.call('addDataLakeFile', {
      params: { id: lake_id, file_id: id },
      signal: ctx.signal,
    });
    if (res.status === 202) {
      const body = (res.json ?? {}) as { confirmation_id?: unknown; confirm_url?: unknown };
      if (typeof body.confirmation_id !== 'string' || typeof body.confirm_url !== 'string')
        return fail('The server asked for confirmation but sent no confirmation id. Try again.');
      return needsConfirmation(`confirmation:${body.confirmation_id}`, body.confirm_url, { lake_id, file_id: id });
    }
    if (res.status === 404) return fail(`The lake is not visible to this key, or file ${id} is not one you may add.`);
    if (res.status === 403 && !isScopeRefusal(res))
      return fail(
        `Adding to the lake was refused: ${apiError(res, 'forbidden')}. The file ${id} stays in your library.`
      );
    if (res.status !== 200) return fail(`${httpFailure(res, 'Adding to the lake', SCOPE)} The file id is ${id}.`);

    const [status] = await pollJobs(
      [{ kind: lakeFileJob, id: lakeFileId(lake_id, id) }],
      inlineBudgetMs(budgetSeconds(wait_seconds, ctx), startedAt),
      ctx
    );
    return settleInline(`lake_file:${lakeFileId(lake_id, id)}`, status, {
      lake_id,
      file_id: id,
      ...(status.result as object),
    });
  },
});
