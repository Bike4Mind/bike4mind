import { z } from 'zod';
import { envelope, ok } from '../../results';
import { defineTool } from '../../tool';
import { expectOk, pageInput, PUBLISH_SCOPE, resolvePublicId, runStep } from './shared';

export const unpublishLiveArtifact = defineTool({
  name: 'unpublish_live_artifact',
  title: 'Unpublish a Live Artifact',
  description:
    'Takes a page down; its share links stop working. Always returns needs_confirmation: nothing happens until ' +
    'the owner approves at confirm_url. Show it to them, then wait_for_job.',
  toolset: 'live_artifacts',
  scope: PUBLISH_SCOPE,
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  inputSchema: { page: pageInput },
  outputSchema: envelope(z.object({ public_id: z.string(), unpublished: z.boolean() })),
  handler: (args, ctx) =>
    runStep(async () => {
      const publicId = await resolvePublicId(ctx, args.page);
      expectOk(
        await ctx.transport.call('deletePublishedPage', { params: { public_id: publicId } }),
        'Unpublishing the page'
      );
      return ok({ public_id: publicId, unpublished: true });
    }),
});
