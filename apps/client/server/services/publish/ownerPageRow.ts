import { topSearchTerms } from '@bike4mind/common';
import { ownerBoundAgentUpdatePermission } from './ownerBoundAgentUpdatePermission';
import { displayReplyTitle } from './plainTitle';

/**
 * The published-page row an owner manages, shared by the Live Artifacts list (listPublishedPages)
 * and the artifact library's page rows (artifactLibraryQuery), so the two never disagree on a
 * page's fields or its displayed title.
 */

// Reply rows published by an older title derivation still store "Recap: *Tides*", "| name | value |"
// or a code fence. The list shows them as the share page does (displayReplyTitle), which needs the
// reply body, so ship it only for reply rows whose title holds a marker character. `q` and the title
// sort still run on the stored value.
const REPLY_TITLE_BODY = {
  $cond: [
    {
      $and: [
        { $eq: ['$source.kind', 'reply'] },
        { $regexMatch: { input: { $ifNull: ['$title', ''] }, regex: '[*_~`|\\[]' } },
      ],
    },
    '$renderedBody',
    '$$REMOVE',
  ],
};

/**
 * The `$project` of a page row. `versionsCount` must already be on the document (an earlier
 * `$addFields`); `replyTitleBody`, `thumbnailKey` and `searchTerms` are consumed by finishPageRow.
 */
export function pageRowProjection({ withSearchTerms }: { withSearchTerms: boolean }): Record<string, unknown> {
  return {
    publicId: 1,
    tier: 1,
    scopeId: 1,
    slug: 1,
    title: 1,
    description: 1,
    tags: 1,
    visibility: 1,
    commentPolicy: 1,
    // Seeds the share dialog's "List in search engines" switch.
    discoverable: 1,
    // Owner-only (not in NON_OWNER_VISIBLE_FIELDS): seeds the "Show in Explore" switch.
    listedInExplore: 1,
    exploreAudience: 1,
    listedForTeam: 1,
    // Owner-only like the listing it belongs to: lets the share dialog tell which team a page is shown to.
    teamOrganizationId: 1,
    // Owner-only (not in listPublishedPages' NON_OWNER_VISIBLE_FIELDS): seeds the agent-updates switch.
    agentUpdatePermission: 1,
    source: 1,
    size: 1,
    publishedAt: 1,
    updatedAt: 1,
    viewCount: 1,
    saveImageCount: 1,
    searchCount: 1,
    // Trimmed to topSearchTerms by finishPageRow. Only the owner's own listing and admins read it.
    ...(withSearchTerms ? { searchTerms: 1 } : {}),
    ownerId: 1,
    publishedAs: 1,
    previousVersionMeta: 1,
    versionsCount: 1,
    // The gate KIND only: the hash must not leave the server even via an aggregate.
    gateKind: '$accessGate.kind',
    replyTitleBody: REPLY_TITLE_BODY,
    thumbnailKey: '$thumbnail.key',
  };
}

/**
 * Turns a projected page row into what the client reads: owner-bound agent permission, top search
 * terms, the display title. Returns the thumbnail key apart, for a caller that may sign it.
 */
export function finishPageRow(raw: Record<string, unknown>): {
  row: Record<string, unknown>;
  thumbnailKey: string | undefined;
} {
  const { replyTitleBody: body, thumbnailKey, searchTerms, ...rest } = raw;
  const managed = { ...rest };
  if ('agentUpdatePermission' in managed) {
    managed.agentUpdatePermission = ownerBoundAgentUpdatePermission(rest);
  }
  const row: Record<string, unknown> = searchTerms
    ? { ...managed, topSearchTerms: topSearchTerms(searchTerms) }
    : managed;
  const titled =
    typeof body === 'string' && typeof row.title === 'string'
      ? { ...row, title: displayReplyTitle(row.title, body) || row.title }
      : row;
  return { row: titled, thumbnailKey: typeof thumbnailKey === 'string' ? thumbnailKey : undefined };
}
