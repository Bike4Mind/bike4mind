import { z } from 'zod';
import { CURSOR_HINT, envelope, fail, ok, paginationInput, UNTRUSTED_NOTE } from '../../results';
import { defineTool } from '../../tool';
import { expectOk, getDetail, pageInput, PUBLISH_SCOPE, resolvePublicId, runStep } from './shared';

const commentPageSchema = z.object({
  public_id: z.string(),
  title: z.string(),
  url: z.string(),
  open_comment_count: z.number(),
});

export const commentItemSchema = z.object({
  id: z.string(),
  page: commentPageSchema.optional(),
  untrusted_author_display_name: z.string(),
  untrusted_body: z.string(),
  untrusted_anchor_text: z.string().nullable().describe('Text of the element the comment is pinned to.'),
  anchor: z.object({ x: z.number().optional(), y: z.number().optional() }).nullable(),
  thread_root_id: z.string().nullable().describe('The comment this one replies to; null for a thread root.'),
  version_sha: z.string().nullable().describe('The sha256_index of the version the comment was left on.'),
  is_current_version: z.boolean(),
  resolved: z.boolean(),
  resolved_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type CommentItem = z.infer<typeof commentItemSchema>;

/** The v1 comment resource (publishedPagePublic.ts) as far as the tools read it. */
export interface CommentRow {
  id: string;
  author_display_name: string;
  body: string;
  anchor: { x?: number; y?: number; element_text?: string } | null;
  thread_root_id: string | null;
  artifact_version_sha: string | null;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
  page?: { public_id: string; title: string; url: string; open_comment_count: number; sha256_index?: string | null };
}

/** Text written by other people goes out only in untrusted_* fields. */
export function toCommentItem(c: CommentRow, currentSha: string | null): CommentItem {
  const { anchor, page } = c;
  return {
    id: c.id,
    ...(page && {
      page: {
        public_id: page.public_id,
        title: page.title,
        url: page.url,
        open_comment_count: page.open_comment_count,
      },
    }),
    untrusted_author_display_name: c.author_display_name,
    untrusted_body: c.body,
    untrusted_anchor_text: anchor?.element_text ?? null,
    anchor: anchor
      ? { ...(anchor.x !== undefined && { x: anchor.x }), ...(anchor.y !== undefined && { y: anchor.y }) }
      : null,
    thread_root_id: c.thread_root_id,
    version_sha: c.artifact_version_sha,
    is_current_version: currentSha !== null && c.artifact_version_sha === currentSha,
    resolved: c.resolved_at !== null,
    resolved_at: c.resolved_at,
    created_at: c.created_at,
    updated_at: c.updated_at,
  };
}

export const listLiveArtifactComments = defineTool({
  name: 'list_live_artifact_comments',
  title: 'List Live Artifact comments',
  description:
    'Comments on your pages. With page: every comment on that page, oldest first. Without: your inbox across all ' +
    'pages, oldest change first; status open (default) or all. To catch up, pass since = the largest updated_at ' +
    'you saw minus a few seconds, and dedupe by id. is_current_version is false for a comment left on an older ' +
    `version. Paginated. ${UNTRUSTED_NOTE}`,
  toolset: 'live_artifacts',
  scope: PUBLISH_SCOPE,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    page: pageInput.optional().describe('One page: its /p/ URL or public id. Omit for the inbox.'),
    since: z.iso
      .datetime({ offset: true })
      .optional()
      .describe('Inbox only: comments created or changed at or after this time.'),
    status: z.enum(['open', 'all']).optional().describe('Inbox only: open (default) or all, including resolved.'),
    ...paginationInput,
  },
  outputSchema: envelope(z.object({ comments: z.array(commentItemSchema), next_cursor: z.string().nullable() })),
  handler: (args, ctx) =>
    runStep(async () => {
      if (args.page && (args.since || args.status)) {
        return fail('since and status are inbox only: omit page, or omit since and status.');
      }
      const query = { limit: args.limit, cursor: args.cursor };
      if (args.page) {
        const publicId = await resolvePublicId(ctx, args.page);
        const { sha256_index } = await getDetail(ctx, publicId);
        const res = await ctx.transport.call('listPublishedPageComments', { params: { public_id: publicId }, query });
        if (res.status === 422 && args.cursor) return fail(CURSOR_HINT);
        const body = expectOk(res, 'Listing comments').json as { data?: CommentRow[]; next_cursor?: string | null };
        return ok({
          comments: (body.data ?? []).map(c => toCommentItem(c, sha256_index)),
          next_cursor: body.next_cursor ?? null,
        });
      }
      const res = await ctx.transport.call('listPublishedPageCommentInbox', {
        query: { ...query, status: args.status ?? 'open', since: args.since },
      });
      if (res.status === 422 && args.cursor) return fail(CURSOR_HINT);
      const body = expectOk(res, 'Listing the comment inbox').json as {
        data?: CommentRow[];
        next_cursor?: string | null;
      };
      return ok({
        comments: (body.data ?? []).map(c => toCommentItem(c, c.page?.sha256_index ?? null)),
        next_cursor: body.next_cursor ?? null,
      });
    }),
});
