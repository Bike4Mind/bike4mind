import { VisibilitySchema } from '@bike4mind/common';
import { z } from 'zod';
import { CURSOR_HINT, envelope, fail, ok, paginationInput } from '../../results';
import { defineTool } from '../../tool';
import { expectOk, PUBLISH_SCOPE, runStep } from './shared';

const pageSummarySchema = z.object({
  public_id: z.string(),
  url: z.string(),
  title: z.string(),
  visibility: z.string(),
  access_gate_kind: z.string().nullable(),
  comment_policy: z.string(),
  file_count: z.number(),
  size_bytes: z.number(),
  published_at: z.string(),
  updated_at: z.string(),
});

interface PageRow {
  public_id: string;
  url: string;
  title: string;
  visibility: string;
  access_gate?: { kind: string } | null;
  comment_policy?: string;
  file_count?: number;
  size_bytes?: number;
  published_at?: string;
  updated_at?: string;
}

export const toPageSummary = (p: PageRow): z.infer<typeof pageSummarySchema> => ({
  public_id: p.public_id,
  url: p.url,
  title: p.title,
  visibility: p.visibility,
  access_gate_kind: p.access_gate?.kind ?? null,
  comment_policy: p.comment_policy ?? 'none',
  file_count: p.file_count ?? 0,
  size_bytes: p.size_bytes ?? 0,
  published_at: p.published_at ?? '',
  updated_at: p.updated_at ?? '',
});

export const listLiveArtifacts = defineTool({
  name: 'list_live_artifacts',
  title: 'List Live Artifacts',
  description:
    'Your published pages (paginated). q searches title and description; visibility ' +
    'filters. Pass a public_id to get_live_artifact for versions, files and share-link views.',
  toolset: 'live_artifacts',
  scope: PUBLISH_SCOPE,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    q: z.string().min(1).max(200).optional().describe('Search title and description.'),
    visibility: VisibilitySchema.optional(),
    ...paginationInput,
  },
  outputSchema: envelope(z.object({ pages: z.array(pageSummarySchema), next_cursor: z.string().nullable() })),
  handler: (args, ctx) =>
    runStep(async () => {
      const res = await ctx.transport.call('listPublishedPages', {
        query: { q: args.q, visibility: args.visibility, limit: args.limit, cursor: args.cursor },
      });
      if (res.status === 422 && args.cursor) return fail(CURSOR_HINT);
      const body = expectOk(res, 'Listing pages').json as { data?: PageRow[]; next_cursor?: string | null };
      return ok({ pages: (body.data ?? []).map(toPageSummary), next_cursor: body.next_cursor ?? null });
    }),
});
