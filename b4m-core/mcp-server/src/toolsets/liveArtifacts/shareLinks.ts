import { z } from 'zod';
import { objectIdSchema } from '../../ids';
import { CURSOR_HINT, envelope, fail, ok, paginationInput } from '../../results';
import { defineTool } from '../../tool';
import { expectOk, pageInput, PUBLISH_SCOPE, resolvePublicId, runStep } from './shared';

const linkSchema = z.object({
  id: z.string(),
  token_hint: z.string(),
  created_at: z.string().nullable(),
  expires_at: z.string().nullable(),
  view_count: z.number(),
  last_viewed_at: z.string().nullable(),
});

export const manageLiveArtifactShareLink = defineTool({
  name: 'manage_live_artifact_share_link',
  title: 'Manage Live Artifact share links',
  description:
    'No-sign-in share links of a page. action list: the live links, each with a 4-character token_hint and never ' +
    'the URL (paginated). create: mints one and returns share_url once; store it, it is never shown again; may ' +
    'return needs_confirmation. revoke: link_id stops working.',
  toolset: 'live_artifacts',
  scope: PUBLISH_SCOPE,
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    action: z.enum(['list', 'create', 'revoke']),
    page: pageInput,
    ...paginationInput,
    expires_at: z.iso.datetime().optional().describe('create: 1 hour to 365 days ahead. Omitted: never expires.'),
    link_id: objectIdSchema.optional().describe('revoke: the id from list or create.'),
  },
  outputSchema: envelope(
    z.object({
      links: z.array(linkSchema).optional(),
      next_cursor: z.string().nullable().optional(),
      id: z.string().optional(),
      share_url: z.string().optional(),
      expires_at: z.string().nullable().optional(),
      revoked: z.boolean().optional(),
    })
  ),
  handler: (args, ctx) =>
    runStep(async () => {
      if (args.action !== 'revoke' && args.link_id) return fail('link_id is only for revoke.');
      if (args.action !== 'create' && args.expires_at) return fail('expires_at is only for create.');
      if (args.action === 'revoke' && !args.link_id) return fail('revoke needs link_id.');
      const params = { public_id: await resolvePublicId(ctx, args.page) };

      if (args.action === 'list') {
        const res = await ctx.transport.call('listPublishedPageShareLinks', {
          params,
          query: { limit: args.limit, cursor: args.cursor },
        });
        if (res.status === 422 && args.cursor) return fail(CURSOR_HINT);
        const body = expectOk(res, 'Listing share links').json as {
          data?: z.infer<typeof linkSchema>[];
          next_cursor?: string | null;
        };
        // Only the documented fields: a token or URL never leaves this tool, whatever the route sends.
        const parsed = z.array(linkSchema).safeParse(body.data ?? []);
        if (!parsed.success)
          return fail('The server answered with share links in an unexpected shape. Try again later.');
        return ok({ links: parsed.data, next_cursor: body.next_cursor ?? null });
      }
      if (args.action === 'create') {
        const res = expectOk(
          await ctx.transport.call('createPublishedPageShareLink', {
            params,
            body: args.expires_at ? { expires_at: args.expires_at } : {},
          }),
          'Creating the share link'
        );
        const link = res.json as { id: string; share_url: string; expires_at: string | null };
        return ok({ id: link.id, share_url: link.share_url, expires_at: link.expires_at ?? null });
      }
      expectOk(
        await ctx.transport.call('revokePublishedPageShareLink', { params: { ...params, link_id: args.link_id! } }),
        'Revoking the share link'
      );
      return ok({ id: args.link_id, revoked: true });
    }),
});
