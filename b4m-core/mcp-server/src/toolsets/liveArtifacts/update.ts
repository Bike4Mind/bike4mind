import {
  CommentPolicySchema,
  PublishAccessGateRequestSchema,
  PublishTagsSchema,
  VisibilitySchema,
} from '@bike4mind/common';
import { z } from 'zod';
import { envelope, fail, ok } from '../../results';
import { defineTool } from '../../tool';
import { expectOk, pageInput, pageResult, pageResultSchema, PUBLISH_SCOPE, resolvePublicId, runStep } from './shared';

const SETTINGS = [
  'title',
  'description',
  'tags',
  'visibility',
  'comment_policy',
  'discoverable',
  'access_gate',
  'embed_origins',
] as const;

export const updateLiveArtifact = defineTool({
  name: 'update_live_artifact',
  title: 'Update a Live Artifact',
  description:
    "Changes a page's settings (omitted ones stay), or rolls its index.html back with restore_version (only " +
    'index.html is restored; the replaced version is archived). Not both in one call. access_gate: null removes ' +
    'the gate. Widening visibility past what the key allows returns needs_confirmation.',
  toolset: 'live_artifacts',
  scope: PUBLISH_SCOPE,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    page: pageInput,
    title: z.string().min(1).max(200).optional(),
    description: z.string().max(1000).optional(),
    tags: PublishTagsSchema.optional().describe('Replaces the list; [] clears it.'),
    visibility: VisibilitySchema.optional(),
    comment_policy: CommentPolicySchema.optional(),
    discoverable: z.boolean().optional().describe('Let search engines index an open public page.'),
    access_gate: z.union([PublishAccessGateRequestSchema, z.null()]).optional(),
    embed_origins: z.array(z.string()).optional().describe('Exact https origins; needs an open public page.'),
    restore_version: z
      .string()
      .min(1)
      .optional()
      .describe('The sha256_index of an earlier version to restore, or "previous".'),
  },
  outputSchema: envelope(pageResultSchema.extend({ restored: z.boolean() })),
  handler: (args, ctx) =>
    runStep(async () => {
      const patch = Object.fromEntries(SETTINGS.filter(k => args[k] !== undefined).map(k => [k, args[k]]));
      const changes = Object.keys(patch).length;
      if (args.restore_version !== undefined && changes) {
        return fail('Pass settings or restore_version, not both. Restore first, then update.');
      }
      if (args.restore_version === undefined && !changes) return fail('Nothing to change.');
      const publicId = await resolvePublicId(ctx, args.page);

      if (args.restore_version !== undefined) {
        const body = args.restore_version === 'previous' ? {} : { sha: args.restore_version };
        const res = expectOk(
          await ctx.transport.call('restorePublishedPageVersion', { params: { public_id: publicId }, body }),
          'Restoring the version'
        );
        return ok({ ...pageResult(res.json as Parameters<typeof pageResult>[0]), restored: true });
      }
      const res = expectOk(
        await ctx.transport.call('updatePublishedPage', { params: { public_id: publicId }, body: patch }),
        'Updating the page'
      );
      return ok({ ...pageResult(res.json as Parameters<typeof pageResult>[0]), restored: false });
    }),
});
