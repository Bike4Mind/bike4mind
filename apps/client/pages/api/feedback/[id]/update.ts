import { FeedbackModel, FeedbackTextModel } from '@bike4mind/database';
import { logEvent } from '@bike4mind/server-utils/utils/analyticsLog';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { FeedbackEvents, truncateFeedbackContent } from '@bike4mind/common';
import { BadRequestError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { originateFeedbackText, reviseFeedbackText } from '@server/utils/feedbackText';
import { hydrateFeedbackText, toRedactedFeedback } from '@server/utils/redactedFeedback';
import { recordFeedbackRead } from '@server/utils/feedbackReadAudit';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';
import { z } from 'zod';

// Triage fields belong to the admin status route (admin/feedback/[id]/status.ts). A `status` equal
// to the stored one is the whole-report echo older clients send and is ignored; a different one is
// rejected rather than stripped, so the caller learns the change did not apply.
const ADMIN_ONLY_FIELDS = [
  'handledBy',
  'handledAt',
  'handledAuditEntryId',
  'resolution',
  'resolutionDuplicateId',
] as const;

const UpdateFeedbackRequestSchema = z.object({
  userId: z.string(),
  // Optional: content now lives in a TTL'd sibling document. Omit to leave it untouched.
  content: z.string().optional(),
  username: z.string(),
  promptMeta: z.object({}).optional(),
  type: z.string().optional(),
});

const handler = baseApi().put(
  asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
    const userId = req.user.id;

    const id = req.query.id;
    if (!id) throw new BadRequestError('Invalid ID');

    if (!req.ability) {
      throw new NotFoundError('Ability not found');
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const adminOnly = ADMIN_ONLY_FIELDS.find(field => body[field] !== undefined);
    if (adminOnly) throw new BadRequestError(`${adminOnly} cannot be set on a report.`);
    const updateData = UpdateFeedbackRequestSchema.parse(body);

    const feedback = isValidObjectId(id) ? await FeedbackModel.findById(id) : null;

    if (!feedback) {
      throw new NotFoundError('Feedback not found');
    }
    const { content, username } = updateData;

    // Authorize against the document instance, not the model class: a by-class
    // CASL check does not evaluate the { userId } ownership condition, so
    // ownership is only enforced when checked against the instance. Admins keep
    // their unconditional update rule and still pass. Reuse the same "not found"
    // response as a missing id so a non-owner cannot distinguish the two.
    if (!req.ability.can('update', feedback)) {
      throw new NotFoundError('Feedback not found');
    }

    if (body.status !== undefined && body.status !== feedback.status) {
      throw new BadRequestError("A report's status cannot be changed here. Admins change it from the Feedback page.");
    }

    // Resolve the sibling write BEFORE the Feedback update, so contentStored (if it changes) can
    // ride in the same $set as username - one write to the permanent document, not two.
    // contentApplied stays true when the caller didn't touch content at all - false only signals
    // a genuine no-op (the sibling had already expired under the 90-day TTL).
    let contentApplied = true;
    // Undefined: caller didn't touch content this request. true: originated a fresh sibling.
    // false: cleared an existing one. Both true/false ride into the same $set below;
    // cleanupOrphanedSibling only guards `true`, since a clear's own deleteOne either succeeds
    // (nothing left to orphan) or throws and aborts the request before any $set is attempted.
    let contentStoredChange: boolean | undefined;
    // True only for the legacy-shape clear below: a pre-migration document that still carries
    // its content directly on the permanent doc has contentStored:false, so the branch above
    // can't signal "unset it" through contentStoredChange without also claiming a sibling changed.
    let unsetLegacyContent = false;
    if (content !== undefined) {
      if (content.trim().length === 0) {
        // Empty content means "clear the text", mirroring the create handler's treatment of an
        // empty submission as nothing to store (index.ts's writeFeedbackText) - without this,
        // an empty string reached FeedbackTextModel.create's required-string validator (which
        // rejects ''), while the sibling-update branch wrote it unvalidated, so the two branches
        // disagreed on what an empty edit meant and one of them 500'd.
        if (feedback.contentStored) {
          await FeedbackTextModel.deleteOne({ _id: id });
          contentStoredChange = false;
        } else {
          // Legacy shape: content lives on the permanent doc itself. Clearing it here must also
          // unset that field, or hydrateFeedbackText's legacy fallback reads it right back in and
          // the clear silently does nothing from the caller's perspective.
          unsetLegacyContent = true;
        }
      } else {
        const { content: truncated, contentTruncated } = truncateFeedbackContent(content);
        if (feedback.contentStored) {
          // Through the shared helper so this and the help router cannot drift on the rule it
          // enforces: no expiresAt is written and nothing is upserted, because expiresAt is
          // immutable and a report whose text already expired must not be resurrected by an edit.
          //
          // Not rolled back if the username update below then fails: the sibling would keep
          // the caller's edited text while the rest of the document reverts. Left as-is rather than
          // adding a compensating write - the sibling holding what the caller actually submitted is
          // arguably closer to correct than reverting it, and the update failing at all is rare.
          contentApplied = await reviseFeedbackText({
            feedbackId: feedback._id,
            content: truncated,
            contentTruncated,
          });
        } else {
          // This report never had text (e.g. a placeholder submission) - originating it now is a
          // fresh write, not a resurrection, so it gets its own full retention window.
          await originateFeedbackText({ feedbackId: feedback._id, content: truncated, contentTruncated });
          contentStoredChange = true;
        }
      }
    }

    // Symmetric with the create handler's own cleanup: a freshly-originated sibling must not
    // outlive the document update that was supposed to record it, whether that update throws or
    // (on a delete race) just returns null.
    const cleanupOrphanedSibling = async (context: string) => {
      if (contentStoredChange !== true) return;
      await FeedbackTextModel.deleteOne({ _id: id }).catch(cleanupError => {
        req.logger.warn(`Failed to delete orphaned FeedbackText sibling after ${context}`, cleanupError);
      });
    };

    let updatedFeedback;
    try {
      updatedFeedback = await FeedbackModel.findOneAndUpdate(
        { _id: id },
        {
          $set: {
            username,
            ...(contentStoredChange !== undefined ? { contentStored: contentStoredChange } : {}),
          },
          // Originating a fresh sibling can happen on a pre-migration document that still carries
          // its content directly on the permanent doc - unset it there too, or it survives
          // forever on a field the 90-day TTL can never reach. Same reason applies when clearing
          // that legacy content outright (unsetLegacyContent).
          ...(contentStoredChange === true || unsetLegacyContent ? { $unset: { content: '' } } : {}),
        },
        { returnDocument: 'after' }
      );
    } catch (error) {
      await cleanupOrphanedSibling('a failed update');
      throw error;
    }
    if (!updatedFeedback) {
      // The document was deleted between the initial findById and this update - findOneAndUpdate
      // returns null rather than throwing in that case, but the sibling still needs cleanup.
      await cleanupOrphanedSibling('a missing update target');
      throw new NotFoundError('Feedback not found');
    }

    // Never log the verbatim report text: CounterLog carries no TTL of its own, and doing so
    // would defeat the 90-day retention this route otherwise enforces.
    await logEvent(
      { userId, type: FeedbackEvents.UPDATE_FEEDBACK, metadata: { id, username } },
      { ability: req.ability }
    );

    // The response carries the report's text, so an admin updating someone else's report has read it:
    // audited before the text is loaded, the same as GET /api/feedback/[id]/read.
    await recordFeedbackRead(req, [{ id, userId: updatedFeedback.userId }]);

    const [hydrated] = await hydrateFeedbackText([toRedactedFeedback(updatedFeedback, req.user?.isAdmin === true)]);
    return res.json({ ...hydrated, contentApplied });
  })
);

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
