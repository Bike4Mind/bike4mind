import { z } from 'zod';
import { objectIdSchema } from '../../ids';
import { envelope, fail, ok } from '../../results';
import { defineTool } from '../../tool';
import {
  expectOk,
  isConfirmation,
  pageInput,
  PUBLISH_SCOPE,
  resolvePublicId,
  runStep,
  StepError,
  withNote,
} from './shared';

/** Any failure as a StepError, so a note can still say what already landed. */
const asStep = (error: unknown): StepError =>
  error instanceof StepError ? error : new StepError(fail(error instanceof Error ? error.message : String(error)));

export const replyToLiveArtifactComment = defineTool({
  name: 'reply_to_live_artifact_comment',
  title: 'Reply to a Live Artifact comment',
  description:
    'Replies to a comment on your page, resolves it (resolve: true) or reopens it (false), or both: reply first. ' +
    'With both reply and resolve: true, the new reply is resolved too, so it does not show as open. A reply is ' +
    'visible to everyone who can see the page. On a page shared beyond what this key may expose, it returns ' +
    'needs_confirmation and nothing is posted until the user approves.',
  toolset: 'live_artifacts',
  scope: PUBLISH_SCOPE,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    page: pageInput,
    comment_id: objectIdSchema.describe(
      "The thread root from list_live_artifact_comments: the comment's thread_root_id when it is not null, else its " +
        'id. A reply posted to a reply starts a separate thread.'
    ),
    reply: z.string().min(1).max(5000).optional().describe('The reply text.'),
    resolve: z.boolean().optional().describe('true resolves the comment, false reopens it.'),
  },
  outputSchema: envelope(
    z.object({
      public_id: z.string(),
      comment_id: z.string(),
      reply_id: z.string().optional(),
      resolved: z.boolean().optional(),
      reply_resolved: z.boolean().optional().describe('true when resolve: true also resolved the new reply.'),
    })
  ),
  handler: (args, ctx) =>
    runStep(async () => {
      if (args.reply === undefined && args.resolve === undefined) return fail('Pass reply, resolve, or both.');
      const publicId = await resolvePublicId(ctx, args.page);
      const params = { public_id: publicId };
      let replyId: string | undefined;

      if (args.reply !== undefined) {
        try {
          const res = expectOk(
            await ctx.transport.call('createPublishedPageComment', {
              params,
              body: { body: args.reply, thread_root_id: args.comment_id },
            }),
            'Posting the reply'
          );
          replyId = (res.json as { id: string }).id;
        } catch (error) {
          if (args.resolve === undefined) throw error;
          // The confirmed job posts the reply and returns its id as comment_id; that reply is open until resolved.
          throw withNote(
            asStep(error),
            !isConfirmation(error)
              ? 'The reply was not posted and resolve was not sent.'
              : args.resolve
                ? `resolve was not sent. If wait_for_job reports done, call again with resolve: true for comment_id ` +
                  `${args.comment_id}, then again with resolve: true and comment_id set to the job's comment_id (the reply). ` +
                  `If it reports cancelled, nothing was posted; leave the comment open. If it reports failed or ` +
                  `outcome_unknown, check list_live_artifact_comments for the reply first, and if it is there, resolve as ` +
                  `on done, otherwise leave the comment open.`
                : `resolve was not sent; call again with resolve: false only once the reply is posted.`
          );
        }
      }
      const setResolved = async (commentId: string, resolved: boolean, action: string) =>
        expectOk(
          await ctx.transport.call('updatePublishedPageComment', {
            params: { ...params, comment_id: commentId },
            body: { resolved },
          }),
          action
        );
      if (args.resolve !== undefined) {
        try {
          await setResolved(
            args.comment_id,
            args.resolve,
            args.resolve ? 'Resolving the comment' : 'Reopening the comment'
          );
        } catch (error) {
          if (!replyId) throw error;
          throw withNote(
            asStep(error),
            isConfirmation(error)
              ? `The reply was posted (reply_id ${replyId}). ` +
                  (args.resolve
                    ? `If wait_for_job reports done, call again with resolve: true for comment_id ${replyId} (the reply).`
                    : 'The job reopens the comment once approved.')
              : args.resolve
                ? `The reply was posted (reply_id ${replyId}). Still left: call again with resolve: true for comment_id ` +
                  `${args.comment_id}, then for comment_id ${replyId} (the reply).`
                : `The reply was posted (reply_id ${replyId}); only reopening comment_id ${args.comment_id} is left.`
          );
        }
      }
      // A reply is its own open comment; left open, it would come back in every open-inbox triage.
      if (replyId && args.resolve === true) {
        try {
          await setResolved(replyId, true, 'Resolving the reply');
        } catch (error) {
          throw withNote(
            asStep(error),
            `The reply was posted (reply_id ${replyId}) and the comment resolved; only the reply is still open: ` +
              `call again with resolve: true for comment_id ${replyId}.`
          );
        }
      }
      return ok({
        public_id: publicId,
        comment_id: args.comment_id,
        ...(replyId && { reply_id: replyId }),
        ...(args.resolve !== undefined && { resolved: args.resolve }),
        ...(replyId && args.resolve === true && { reply_resolved: true }),
      });
    }),
});
