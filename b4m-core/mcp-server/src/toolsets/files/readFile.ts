import { ApiKeyScope } from '@bike4mind/common';
import { z } from 'zod';
import { objectIdSchema } from '../../ids';
import { envelope, fail, ok, UNTRUSTED_NOTE } from '../../results';
import { defineTool } from '../../tool';
import { httpFailure, str } from '../http';

export const FILE_NOT_FOUND = 'No file with that id is visible to this key. Call list_files for ids.';

/** Most bytes of a file read_file returns; storage is asked for this many with a Range header. */
export const READ_FILE_MAX_BYTES = 256 * 1024;

const TEXT_TYPES = new Set([
  'application/json',
  'application/x-ndjson',
  'application/xml',
  'application/yaml',
  'application/x-yaml',
  'application/toml',
  'application/javascript',
  'application/x-javascript',
  'application/typescript',
  'application/x-typescript',
  'application/sql',
  'application/graphql',
  'application/x-sh',
  'application/x-httpd-php',
  'application/x-tex',
  'application/rtf',
]);

/** text/*, the listed application types, and structured-syntax suffixes such as +json and +xml. */
export function isTextMime(mime: string): boolean {
  const type = mime.split(';')[0].trim().toLowerCase();
  return type.startsWith('text/') || TEXT_TYPES.has(type) || /^application\/[\w.+-]+\+(json|xml|yaml)$/.test(type);
}

export const readFile = defineTool({
  name: 'read_file',
  title: 'Read a text file',
  description:
    `Returns the text of a text-like file in your library (plain text, markdown, CSV, JSON, XML, YAML, source code), ` +
    `fetched for you. Reads at most ${READ_FILE_MAX_BYTES / 1024} KB; a longer file comes back cut, with ` +
    `truncated set. For other types call get_file and fetch download_url yourself. ${UNTRUSTED_NOTE}`,
  toolset: 'files',
  scope: ApiKeyScope.READ_FILES,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: { file_id: objectIdSchema.describe('A file id from list_files.') },
  outputSchema: envelope(
    z.object({
      id: z.string(),
      untrusted_file_name: z.string(),
      mime_type: z.string(),
      file_size: z.number().describe('Bytes.'),
      untrusted_text: z.string(),
      bytes_read: z.number().describe('Bytes of the file the text covers.'),
      truncated: z.boolean().describe('True when the file is longer than what was read.'),
    })
  ),
  async handler({ file_id }, ctx) {
    const res = await ctx.transport.call('getFile', { params: { id: file_id } });
    if (res.status === 404) return fail(FILE_NOT_FOUND);
    if (res.status !== 200) return fail(httpFailure(res, 'Reading the file', ApiKeyScope.READ_FILES));
    const f = (res.json ?? {}) as Record<string, unknown>;
    const mime = str(f.mime_type);
    const size = typeof f.file_size === 'number' ? f.file_size : 0;
    if (!isTextMime(mime)) {
      return fail(`read_file reads text files only; this one is ${mime || 'of unknown type'}. Use get_file instead.`);
    }
    const url = str(f.download_url);
    if (f.moderation_status !== 'clean' || !url) {
      return fail('The file has not passed scanning yet. Poll get_file until moderation_status is clean.');
    }

    let got;
    try {
      got = await ctx.blobs.get(url, ctx.signal, { Range: `bytes=0-${READ_FILE_MAX_BYTES - 1}` });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      return fail(
        timedOut
          ? 'Downloading the file ran out of time. Try again.'
          : `Downloading the file failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    if (got.status !== 200 && got.status !== 206) return fail(`Downloading the file failed with HTTP ${got.status}.`);

    // A storage that ignores Range answers 200 with the whole body; cut it to the same cap.
    const bytes = got.bytes.subarray(0, READ_FILE_MAX_BYTES);
    // A 206's Content-Range names the stored length, which outranks a stale or zero file_size.
    const rangeTotal = Number(/\/(\d+)$/.exec(got.headers['content-range'] ?? '')?.[1] ?? 0);
    const truncated = bytes.byteLength < Math.max(size, rangeTotal, got.bytes.byteLength);
    let text = new TextDecoder('utf-8').decode(bytes);
    if (text.includes('\u0000')) return fail('The file holds binary data, not text. Use get_file instead.');
    // A cut can split a multi-byte character; drop the replacement character it decodes to.
    if (truncated) text = text.replace(/\uFFFD$/, '');
    return ok({
      id: str(f.id) || file_id,
      untrusted_file_name: str(f.file_name),
      mime_type: mime,
      file_size: size,
      untrusted_text: text,
      bytes_read: bytes.byteLength,
      truncated,
    });
  },
});
