import { anyTemporarySession } from '@bike4mind/server-utils/sessions/temporarySessionGuard';
import { recordRequestFeatureUsed } from '@bike4mind/server-utils/analytics/featureUsed';
import { outboundActionGate } from '@server/auth/assertOutboundActionAllowed';
import { assertPublicationPublicLink } from '@server/services/publish/organizationPolicy';
import { baseApi } from '@server/middlewares/baseApi';
import { Quest, Session } from '@bike4mind/database';
import {
  PublishReplyRequestSchema,
  type PublishResult,
  type CitableSource,
  visibleReplyText,
  TEMPORARY_SESSION_REFUSAL,
} from '@bike4mind/common';
import { resolveVisibility, checkScopePermission, type PublishUser } from '@server/services/publish';
import { settlePublication } from '@server/services/publish/settlePublication';
import {
  assertMayPublishAsOrganization,
  assertOfficialShape,
  officialScopeId,
} from '@server/services/publish/officialPublication';
import { unpublishUserArtifactsBySource } from '@bike4mind/server-utils/services/publish/purgeUserPublishedArtifacts';
import { deriveReplyTitle, truncateAtWord } from '@server/services/publish/plainTitle';

/**
 * POST /api/publish/reply - publish a single assistant reply as a public viewer
 * page. Unlike bundles, replies skip the upload->S3->finalize dance: we snapshot
 * the reply markdown into the record (renderedBody) and serve it server-side at
 * /p/r/{publicId}. Re-publishing the same message updates the owner's existing record in place
 * (same publicId), including its scope and visibility.
 */

/**
 * Extract the assistant reply as markdown, mirroring the client's extractReplies:
 * prefer the `replies[]` array (the server streams into it), fall back to the flat
 * `reply`, then to text blocks in `structuredReplies`. Hidden reasoning is stripped by
 * `visibleReplyText`, the same rule the transcript renders by - a published page must not
 * show text the chat hides, and vice versa.
 */
function extractReplyMarkdown(quest: {
  reply?: string | null;
  replies?: string[] | null;
  structuredReplies?: Array<{ content?: unknown }> | null;
}): string {
  const parts =
    Array.isArray(quest.replies) && quest.replies.length > 0 ? quest.replies : quest.reply ? [quest.reply] : [];

  const out: string[] = [];
  for (const part of parts) {
    const cleaned = visibleReplyText(part);
    if (cleaned) out.push(cleaned);
  }
  let combined = out.join('').trim();

  // Fallback: flatten text blocks from structuredReplies (tool-use / thinking format).
  if (!combined && Array.isArray(quest.structuredReplies)) {
    combined = quest.structuredReplies
      .flatMap(sr => (Array.isArray(sr?.content) ? sr.content : []))
      .map(block => {
        if (typeof block === 'string') return block;
        const b = block as { type?: string; text?: string };
        return b?.text ?? '';
      })
      .join('')
      .trim();
  }
  return combined;
}

const handler = baseApi().post(outboundActionGate(), async (req, res) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  const parsed = PublishReplyRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid request', details: parsed.error.issues });
  }
  const body = parsed.data;
  const userId = String(req.user.id);

  // Load the message (a Quest). The streamed answer lives in `replies[]`
  // (authoritative), falling back to the flat `reply`, then to text blocks in
  // `structuredReplies` - mirror the UI's extractReplies so a published reply
  // matches what the user sees on screen.
  const quest = await Quest.findOne({ _id: body.messageId, sessionId: body.sessionId })
    .select('reply replies structuredReplies promptMeta.citables')
    .lean<{
      _id: unknown;
      reply?: string | null;
      replies?: string[] | null;
      structuredReplies?: Array<{ content?: unknown }> | null;
      promptMeta?: { citables?: CitableSource[] } | null;
    } | null>();
  if (!quest) {
    return res.status(404).json({ error: 'Reply not found' });
  }

  // Ownership lives on the Session, not the Quest: ChatHistoryItemSchema has no
  // top-level userId, so read the owner from the parent session (userId is
  // required there). Reading it off the Quest silently 403s every non-admin.
  const session = await Session.findById(body.sessionId)
    .select('userId')
    .lean<{ _id: unknown; userId: string } | null>();
  if (!session) {
    return res.status(404).json({ error: 'Reply not found' });
  }
  if (String(session.userId) !== userId && !req.user.isAdmin) {
    return res.status(403).json({ error: 'You can only publish your own replies' });
  }
  if (await anyTemporarySession([body.sessionId])) {
    return res.status(403).json({ error: `${TEMPORARY_SESSION_REFUSAL} published.` });
  }
  const markdown = extractReplyMarkdown(quest);
  if (!markdown) {
    return res.status(400).json({ error: 'This message has no reply content to publish' });
  }

  // user tier defaults to the caller's own scope.
  const tier = body.tier;
  const scopeId = officialScopeId({
    publishedAs: body.publishedAs,
    scopeId: body.scopeId ?? (tier === 'user' ? userId : ''),
  });
  if (!scopeId) {
    return res.status(400).json({ error: 'scopeId is required for non-user scopes' });
  }
  // Authorize the TARGET scope - not just source ownership - so a user can't
  // publish their own reply into another org's/project's scope (cross-scope
  // content injection). Mirrors upload-url.ts / finalize.ts.
  const publishUser: PublishUser = {
    id: userId,
    username: (req.user as { username?: string }).username,
    isAdmin: req.user.isAdmin,
    organizationId: req.user.organizationId ? String(req.user.organizationId) : null,
  };
  if (!body.publishedAs) {
    const perm = await checkScopePermission({ user: publishUser, tier, scopeId });
    if (!perm.ok) {
      return res.status(perm.status).json({ error: perm.error });
    }
  }
  const viz = resolveVisibility(tier, body.visibility);
  if (!viz.ok) {
    return res.status(400).json({ error: viz.error, code: viz.code });
  }
  assertOfficialShape({ publishedAs: body.publishedAs, tier, scopeId, visibility: viz.visibility });
  if (body.publishedAs) await assertMayPublishAsOrganization(scopeId, userId);
  if (viz.visibility === 'public')
    await assertPublicationPublicLink({ tier, scopeId, source: { sessionId: body.sessionId } });

  // Store the ids as the database spells them: the lookups above cast case-insensitively, while the
  // take-down on message/notebook delete (purgeOwnerPublishedArtifactsBySource) matches exact strings.
  const source = { kind: 'reply' as const, sessionId: String(session._id), messageId: String(quest._id) };

  // One publication per owner+reply, rewritten in place on re-publish - see settlePublication.
  const settled = await settlePublication({
    ownerId: userId,
    isAdmin: req.user.isAdmin,
    ownerCreatedAt: req.user.createdAt,
    source,
    tier,
    scopeId,
    publishedAs: body.publishedAs,
    visibility: viz.visibility,
    title: body.title?.trim() || deriveReplyTitle(markdown),
    renderedBody: markdown,
    extraSet: { citables: quest.promptMeta?.citables ?? undefined },
    logger: req.logger,
  });
  if (!settled.ok) {
    return res.status(settled.status).json(settled.body);
  }
  const { saved, slug, publishedAt } = settled;

  // A message delete that committed while this publish was in flight ran its take-down before this
  // page existed, so re-check the message after the write and take the page back down if it is gone.
  // Pairs with the post-commit sweep in pages/api/v1/sessions/[id]/messages/[messageId].ts. Matches
  // Quest.sessionId (a plain String) exactly as the lookup above did, so a live message never misses.
  // An official post outlives its source message, so there is nothing to take back down.
  const stillLive =
    saved.publishedAs || (await Quest.findOne({ _id: quest._id, sessionId: body.sessionId }).select('_id').lean());
  if (!stillLive) {
    await unpublishUserArtifactsBySource(
      userId,
      { kind: 'replyMessage', sessionId: source.sessionId, messageIds: [source.messageId] },
      { logger: req.logger }
    );
    return res.status(404).json({ error: 'Reply not found' });
  }

  req.logger.info(`[PUBLISH] reply session=${body.sessionId} msg=${body.messageId} → /p/r/${saved.publicId}`);

  const response: PublishResult = {
    publicId: saved.publicId,
    url: `/p/r/${saved.publicId}`,
    // The saved page's own scope: a page converted into an official post is updated where it is now.
    tier: saved.tier,
    scopeId: saved.scopeId,
    slug,
    visibility: viz.visibility,
    publishedAt: publishedAt.toISOString(),
  };
  // A re-publish rewrites the existing row, so only a row this write created is a first publish.
  if (saved.createdAt >= publishedAt) await recordRequestFeatureUsed(req, 'artifact_published');
  return res.status(200).json(response);
});

export { truncateAtWord };

export const config = {
  api: { externalResolver: true },
};

export default handler;
