import { ApiKeyScope } from '@bike4mind/common';
import { z } from 'zod';
import { objectIdSchema } from '../../ids';
import { CURSOR_HINT, envelope, fail, ok, paginationInput, UNTRUSTED_NOTE } from '../../results';
import { defineTool } from '../../tool';
import { httpFailure, nextCursor, str, strOrNull } from '../http';
import { addToLake } from './addToLake';
import { FILE_NOT_FOUND as NOT_FOUND, readFile } from './readFile';

const MODERATION = ['pending', 'scanning', 'clean', 'blocked'] as const;

const fileSchema = z.object({
  id: z.string(),
  untrusted_file_name: z.string(),
  mime_type: z.string(),
  file_size: z.number().describe('Bytes.'),
  moderation_status: z
    .enum(MODERATION)
    .nullable()
    .describe('A file is readable once clean; a fresh upload passes pending and scanning first.'),
  created_at: z.string().nullable(),
});

// FileSummarySchema / FileResponseSchema in @bike4mind/common (schemas/publicFile.ts).
const toFile = (f: Record<string, unknown>): z.infer<typeof fileSchema> => ({
  id: str(f.id),
  untrusted_file_name: str(f.file_name),
  mime_type: str(f.mime_type),
  file_size: typeof f.file_size === 'number' ? f.file_size : 0,
  moderation_status: MODERATION.find(m => m === f.moderation_status) ?? null,
  created_at: strOrNull(f.created_at),
});

export const listFiles = defineTool({
  name: 'list_files',
  title: 'List files',
  description: `Lists the files in your library, newest first, optionally filtered by name. Paginated. ${UNTRUSTED_NOTE}`,
  toolset: 'files',
  scope: ApiKeyScope.READ_FILES,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    search: z.string().min(1).max(200).optional().describe('Case-insensitive substring of the file name.'),
    ...paginationInput,
  },
  outputSchema: envelope(z.object({ files: z.array(fileSchema), next_cursor: z.string().nullable() })),
  async handler({ search, limit, cursor }, ctx) {
    const res = await ctx.transport.call('listFiles', { query: { limit, cursor, search } });
    if (res.status === 422) return fail(CURSOR_HINT);
    if (res.status !== 200) return fail(httpFailure(res, 'Listing files', ApiKeyScope.READ_FILES));
    const body = (res.json ?? {}) as { data?: Record<string, unknown>[]; next_cursor?: unknown };
    return ok({ files: (body.data ?? []).map(toFile), next_cursor: nextCursor(body) });
  },
});

export const getFile = defineTool({
  name: 'get_file',
  title: 'Get a file',
  description:
    'Returns one file with a short-lived download_url, null until the file has passed scanning. The URL needs no ' +
    `auth and expires at download_url_expires_at; fetch it with your own HTTP client. ${UNTRUSTED_NOTE}`,
  toolset: 'files',
  scope: ApiKeyScope.READ_FILES,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: { file_id: objectIdSchema.describe('A file id from list_files.') },
  outputSchema: envelope(
    fileSchema.extend({ download_url: z.string().nullable(), download_url_expires_at: z.string().nullable() })
  ),
  async handler({ file_id }, ctx) {
    const res = await ctx.transport.call('getFile', { params: { id: file_id } });
    if (res.status === 404) return fail(NOT_FOUND);
    if (res.status !== 200) return fail(httpFailure(res, 'Reading the file', ApiKeyScope.READ_FILES));
    const f = (res.json ?? {}) as Record<string, unknown>;
    return ok({
      ...toFile(f),
      download_url: strOrNull(f.download_url),
      download_url_expires_at: strOrNull(f.download_url_expires_at),
    });
  },
});

/** POSIX single-quoting: safe to paste into a shell whatever the value holds. */
const shq = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

export const uploadFile = defineTool({
  name: 'upload_file',
  title: 'Upload a file',
  description:
    'Reserves a new file in your library and returns a presigned upload URL, the headers to send and a ready curl ' +
    'line. PUT exactly file_size bytes there before upload_url_expires_at; then poll get_file until ' +
    'moderation_status is clean. Counts against your storage quota.',
  toolset: 'files',
  scope: ApiKeyScope.WRITE_FILES,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: {
    file_name: z.string().min(1).max(255).describe('Name with extension, e.g. notes.pdf.'),
    mime_type: z.string().min(1).max(255).describe('e.g. application/pdf. Unsupported types are refused.'),
    file_size: z.number().int().positive().describe('Exact size in bytes; a PUT of any other length is refused.'),
  },
  outputSchema: envelope(
    z.object({
      file_id: z.string(),
      upload_url: z.string(),
      headers: z.record(z.string(), z.string()),
      upload_url_expires_at: z.string(),
      curl: z.string(),
    })
  ),
  async handler({ file_name, mime_type, file_size }, ctx) {
    const res = await ctx.transport.call('createFileUpload', { body: { file_name, mime_type, file_size } });
    if (res.status !== 201 && res.status !== 200)
      return fail(httpFailure(res, 'Reserving the upload', ApiKeyScope.WRITE_FILES));
    const body = (res.json ?? {}) as Record<string, unknown>;
    const uploadUrl = str(body.upload_url);
    // The URL is create-only (createPresignedUpload.ts): storage refuses a PUT without If-None-Match.
    const headers = { 'Content-Type': mime_type, 'If-None-Match': '*' };
    const flags = Object.entries(headers).map(([k, v]) => `-H ${shq(`${k}: ${v}`)}`);
    return ok({
      file_id: str(body.id),
      upload_url: uploadUrl,
      headers,
      upload_url_expires_at: str(body.upload_url_expires_at),
      curl: ['curl -fsS -X PUT', ...flags, `--data-binary @${shq(file_name)}`, shq(uploadUrl)].join(' '),
    });
  },
});

export const fileTools = [listFiles, getFile, readFile, uploadFile, addToLake];
