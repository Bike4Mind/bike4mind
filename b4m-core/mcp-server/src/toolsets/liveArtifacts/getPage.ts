import type { PublishedPageDetail } from '@bike4mind/common';
import { z } from 'zod';
import type { ToolContext } from '../../context';
import { envelope, fail, ok, UNTRUSTED_NOTE } from '../../results';
import { defineTool } from '../../tool';
import {
  addNote,
  expectOk,
  getDetail,
  pageInput,
  PUBLISH_SCOPE,
  READBACK_UNAVAILABLE_NOTE,
  ReadbackUnavailable,
  readFile,
  resolvePublicId,
  runStep,
  StepError,
} from './shared';

export const SOURCE_MAX_FILES = 20;
export const SOURCE_MAX_BYTES_PER_FILE = 16 * 1024;
/** Larger text files are listed as skipped rather than downloaded whole to send 16 KB of them. */
const SOURCE_MAX_DOWNLOAD_BYTES = 1024 * 1024;
const SHARE_LINK_PAGE = 100;

const TEXT_MIME = /^(text\/|application\/(json|javascript|xml|ld\+json)|image\/svg\+xml)/;
const TEXT_EXT = /\.(html?|css|m?js|json|svg|md|txt|xml|csv)$/i;
const isText = (f: { path: string; mime_type: string }) => TEXT_MIME.test(f.mime_type) || TEXT_EXT.test(f.path);

const shareLinkSchema = z.object({
  id: z.string(),
  token_hint: z.string(),
  created_at: z.string().nullable(),
  expires_at: z.string().nullable(),
  view_count: z.number(),
  last_viewed_at: z.string().nullable(),
});

const sourceSchema = z.object({
  files: z.array(z.object({ path: z.string(), size: z.number(), truncated: z.boolean(), untrusted_text: z.string() })),
  skipped: z.array(z.object({ path: z.string(), reason: z.string() })),
});

/** The first `max` bytes as text, cut back to a whole UTF-8 character. */
export function utf8Head(bytes: Uint8Array, max: number): { text: string; truncated: boolean } {
  if (bytes.byteLength <= max) return { text: new TextDecoder().decode(bytes), truncated: false };
  let end = max;
  // Step back over continuation bytes (10xxxxxx) so the cut lands on a character boundary.
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return { text: new TextDecoder().decode(bytes.subarray(0, end)), truncated: true };
}

async function readSource(ctx: ToolContext, detail: PublishedPageDetail) {
  const files: z.infer<typeof sourceSchema>['files'] = [];
  const skipped: z.infer<typeof sourceSchema>['skipped'] = [];
  let note: string | undefined;
  for (const f of detail.files) {
    if (!isText(f)) skipped.push({ path: f.path, reason: 'binary' });
    else if (f.size > SOURCE_MAX_DOWNLOAD_BYTES) skipped.push({ path: f.path, reason: 'too large' });
    else if (files.length >= SOURCE_MAX_FILES || note) skipped.push({ path: f.path, reason: 'not read' });
    else {
      try {
        const { text, truncated } = utf8Head(await readFile(ctx, detail.public_id, f.path), SOURCE_MAX_BYTES_PER_FILE);
        files.push({ path: f.path, size: f.size, truncated, untrusted_text: text });
      } catch (error) {
        if (error instanceof ReadbackUnavailable) {
          note = READBACK_UNAVAILABLE_NOTE;
          skipped.push({ path: f.path, reason: 'not read' });
        } else if (ctx.signal?.aborted) {
          throw new StepError(
            fail("Reading the page's files ran out of time. Call again with include_source: false, or retry.")
          );
        } else if (error instanceof StepError) {
          // One unreadable file (404, host refusal) should not cost the caller the rest of the page.
          skipped.push({ path: f.path, reason: 'read failed' });
        } else throw error;
      }
    }
  }
  return { source: { files, skipped }, note };
}

export const getLiveArtifact = defineTool({
  name: 'get_live_artifact',
  title: 'Get a Live Artifact',
  description:
    'One of your pages: settings, gate kind, comment policy, open comment count, current sha256_index, stored ' +
    'versions (pass one as restore_version to update_live_artifact), files, and share links with view counts (never ' +
    `their URL). include_source adds up to ${SOURCE_MAX_FILES} text files, ${SOURCE_MAX_BYTES_PER_FILE / 1024} KB ` +
    `each. ${UNTRUSTED_NOTE}`,
  toolset: 'live_artifacts',
  scope: PUBLISH_SCOPE,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    page: pageInput,
    include_source: z.boolean().default(false).describe('Also return the text of the current files.'),
  },
  outputSchema: envelope(
    z.object({
      public_id: z.string(),
      url: z.string(),
      title: z.string(),
      description: z.string().nullable(),
      tags: z.array(z.string()),
      visibility: z.string(),
      access_gate_kind: z.string().nullable(),
      comment_policy: z.string(),
      open_comment_count: z.number(),
      sha256_index: z.string().nullable(),
      published_at: z.string(),
      updated_at: z.string(),
      versions: z.array(
        z.object({
          sha256_index: z.string(),
          published_at: z.string(),
          size_bytes: z.number(),
          file_count: z.number(),
          is_current: z.boolean(),
        })
      ),
      files: z.array(z.object({ path: z.string(), size: z.number(), mime_type: z.string() })),
      share_links: z.array(shareLinkSchema),
      share_links_truncated: z.boolean(),
      source: sourceSchema.optional(),
    })
  ),
  handler: (args, ctx) =>
    runStep(async () => {
      const publicId = await resolvePublicId(ctx, args.page);
      const detail = await getDetail(ctx, publicId);
      const links = expectOk(
        await ctx.transport.call('listPublishedPageShareLinks', {
          params: { public_id: publicId },
          query: { limit: SHARE_LINK_PAGE },
        }),
        'Listing share links'
      ).json as { data?: unknown[]; next_cursor?: string | null };
      // Only the documented fields: a token or URL never leaves this tool, whatever the route sends.
      const shareLinks = (links.data ?? []).flatMap(l => {
        const parsed = shareLinkSchema.safeParse(l);
        return parsed.success ? [parsed.data] : [];
      });
      const read = args.include_source ? await readSource(ctx, detail) : undefined;

      const result = ok({
        public_id: detail.public_id,
        url: detail.url,
        title: detail.title,
        description: detail.description,
        tags: detail.tags,
        visibility: detail.visibility,
        access_gate_kind: detail.access_gate?.kind ?? null,
        comment_policy: detail.comment_policy,
        open_comment_count: detail.open_comment_count,
        sha256_index: detail.sha256_index,
        published_at: detail.published_at,
        updated_at: detail.updated_at,
        versions: (detail.versions ?? []).map(v => ({ ...v, is_current: v.sha256_index === detail.sha256_index })),
        files: detail.files.map(f => ({ path: f.path, size: f.size, mime_type: f.mime_type })),
        share_links: shareLinks,
        share_links_truncated: Boolean(links.next_cursor),
        ...(read && { source: read.source }),
      });
      return read?.note ? addNote(result, read.note) : result;
    }),
});
