import '../../registerMongoosePlugins';
import mongoose, { Schema, model, Document, Model, Types } from 'mongoose';
import type {
  ExploreReactionCounts,
  ExploreStats,
  PublishedArtifact as PublishedArtifactData,
} from '@bike4mind/common';
import BaseRepository from '@bike4mind/db-core';
import { UNLISTED_FROM_EXPLORE } from './exploreListedFilter';

/**
 * PublishedArtifact - B4M's instantiation of the `artifact-publishing` blueprint.
 * One record backs all three share surfaces (bundle / reply / fabfile) via the
 * `source` discriminator. Primary key is the compound triple { tier, scopeId, slug },
 * unique among non-deleted rows; `publicId` is the short id used in `/p/...` URLs.
 *
 * Mongoose's default `id` virtual (hex of `_id`) satisfies IMongoDocument, so no
 * custom `id` field is needed. Indexes are declared via schema.index() per the
 * repo's MongoDB Index Guidelines (no `index: true` on fields).
 */
/**
 * Optional access gate layered ON TOP of `visibility: 'public'` (issue #383).
 * Orthogonal to the visibility ladder so the shared `PublishVisibility` type
 * (in @bike4mind/common) stays untouched:
 *  - passphrase -> anyone with the link who presents the passphrase
 *  - domain     -> logged-in viewers whose VERIFIED email domain is allowlisted
 * Declared host-side only for now; lift into the common contract in a follow-up.
 */
export interface PublishedArtifactAccessGate {
  kind: 'passphrase' | 'domain';
  /** bcrypt hash; `select: false` in the schema so reads never leak it by default. */
  passphraseHash?: string | null;
  /** Lowercased email-domain allowlist, stored AS ENTERED (never reduced to eTLD+1).
   *  A viewer matches when their verified email host equals an entry or is a subdomain
   *  of it: `acme.com` admits `mail.acme.com`, but `acme.onmicrosoft.com` does NOT
   *  admit `evil.onmicrosoft.com`. Enforced in checkAccessGate. */
  allowedDomains?: string[];
}

/**
 * Owner-only screenshot of a bundle's current version, rendered off the request path by the
 * publish-thumbnail worker (apps/workers/src/queueHandlers/publishThumbnail.ts). `key` lives in
 * the private published-artifacts bucket under PUBLISH_THUMBNAIL_PREFIX and is only ever handed
 * out as a short-lived presigned GET on the owner's own management listing, or in Explore once the
 * owner lists the page there - never on a serve, share or meta surface. Declared host-side only, like accessGate.
 */
export interface PublishedArtifactThumbnail {
  key: string;
  /** sha256Index of the index.html the image depicts; stale once it differs from the artifact's. */
  versionId: string;
  renderedAt: Date;
}

export interface IPublishedArtifactDocument extends Omit<PublishedArtifactData, 'createdAt' | 'updatedAt'>, Document {
  id: string; // required by IMongoDocument (Mongoose's Document.id is optional)
  createdAt: Date;
  updatedAt: Date;
  /** A required key so permission checks cannot be handed a page without it (ControlledPublication). */
  publishedAs: PublishedArtifactData['publishedAs'];
  accessGate?: PublishedArtifactAccessGate | null;
  thumbnail?: PublishedArtifactThumbnail | null;
  /** Current index payload relative to storageKeyPrefix; missing on legacy canonical writes. */
  indexObjectPath?: string | null;
  /** Set only by the v1 publish endpoint, to the artifact id it published; absent on every other page. Backs the
   *  one-live-page-per-artifact unique index, which the web flow (several slugs per artifact) must stay outside of. */
  v1ArtifactId?: string | null;
  verifiedExternalViewCount?: number;
  reviewedReportCount?: number;
  /** Written by runExploreScores; absent until the page is first scored. */
  exploreStats?: ExploreStats;
  /** All-time Explore reactions by type; kept by the reactions route and recomputed by runExploreScores. */
  reactionCounts?: ExploreReactionCounts;
  softDelete(deletedBy?: string): Promise<IPublishedArtifactDocument>;
  restore(): Promise<IPublishedArtifactDocument>;
}

const ArtifactFileSubSchema = new Schema(
  {
    path: { type: String, required: true },
    size: { type: Number, required: true, min: 0 },
    mimeType: { type: String, required: true },
    sha256: { type: String, required: true },
  },
  { _id: false }
);

const SizeSubSchema = new Schema(
  {
    totalBytes: { type: Number, required: true, min: 0, default: 0 },
    fileCount: { type: Number, required: true, min: 0, default: 0 },
  },
  { _id: false }
);

const VersionMetaSubSchema = new Schema(
  {
    publishedAt: { type: Date, required: true },
    publishedBy: { type: String, required: true },
    size: { type: SizeSubSchema, required: true },
    sha256Index: { type: String, required: true },
    /** See ArtifactVersionMetaSchema in @bike4mind/common: archived index.html bytes, quota-counted. */
    indexBytes: { type: Number, min: 0 },
  },
  { _id: false }
);

const AccessGateSubSchema = new Schema(
  {
    kind: { type: String, required: true, enum: ['passphrase', 'domain'] },
    // Never selected by default: management GET/PATCH responses and the serve
    // route's lean reads must not carry the hash. The passphrase-verify route
    // opts in explicitly with .select('+accessGate.passphraseHash').
    passphraseHash: { type: String, default: null, select: false },
    allowedDomains: { type: [String], default: undefined },
  },
  { _id: false }
);

const ThumbnailSubSchema = new Schema(
  {
    key: { type: String, required: true },
    versionId: { type: String, required: true },
    renderedAt: { type: Date, required: true },
  },
  { _id: false }
);

/**
 * One no-sign-in share link. Keeps its `_id` (unlike the other subschemas here) because the
 * owner UI needs an opaque handle to revoke a single link by - the token itself must never
 * make that round trip, since it is the capability.
 *
 * `viewCount` is per LINK and is deliberately not the artifact's `viewCount`/`externalViewCount`:
 * those count every serve, and `externalViewCount` requires the viewer to be signed in, which a
 * share viewer essentially never is. Bumped by the serve route (#3255 step 2) for any
 * non-crawler view that resolved through that entry, signed in or not - owner-excluded only
 * when the owner is AUTHENTICATED, since an anonymous request carries nothing to tell the
 * owner apart from a stranger.
 */
const ShareTokenSubSchema = new Schema({
  token: { type: String, required: true },
  createdAt: { type: Date, default: Date.now },
  /** Non-null once revoked; the entry stays so the token cannot be re-minted. */
  revokedAt: { type: Date, default: null },
  /** Null (or absent on entries written before expiry existed) means the link never expires. */
  expiresAt: { type: Date, default: null },
  viewCount: { type: Number, default: 0, min: 0 },
  lastViewedAt: { type: Date, default: null },
});

const DailyViewSubSchema = new Schema(
  {
    /** `YYYY-MM-DD`, UTC. */
    day: { type: String, required: true },
    count: { type: Number, default: 0, min: 0 },
  },
  { _id: false }
);

const ExplorePeriodStatsSubSchema = new Schema(
  {
    views: { type: Number, default: 0 },
    score: { type: Number, default: 0 },
    hot: { type: Number, default: 0 },
    useful: { type: Number, default: 0 },
    beautiful: { type: Number, default: 0 },
    mindblown: { type: Number, default: 0 },
  },
  { _id: false }
);

const ReactionCountsSubSchema = new Schema(
  {
    hot: { type: Number, default: 0, min: 0 },
    useful: { type: Number, default: 0, min: 0 },
    beautiful: { type: Number, default: 0, min: 0 },
    mindblown: { type: Number, default: 0, min: 0 },
  },
  { _id: false }
);

/** See ExploreStats in @bike4mind/common. */
const ExploreStatsSubSchema = new Schema(
  {
    computedAt: { type: Date, required: true },
    previousWeekViews: { type: Number, default: 0 },
    day: { type: ExplorePeriodStatsSubSchema, required: true },
    week: { type: ExplorePeriodStatsSubSchema, required: true },
    month: { type: ExplorePeriodStatsSubSchema, required: true },
  },
  { _id: false }
);

/** See `agentUpdatePermission` on PublishedArtifactSchema in @bike4mind/common. */
const AgentUpdatePermissionSubSchema = new Schema(
  {
    visibility: { type: String, required: true, enum: ['private', 'project', 'organization', 'public'] },
    grantedBy: { type: String, required: true },
    grantedAt: { type: Date, required: true },
  },
  { _id: false }
);

const SourceSubSchema = new Schema(
  {
    kind: { type: String, required: true, enum: ['bundle', 'reply', 'fabfile'] },
    artifactId: { type: String },
    sessionId: { type: String },
    messageId: { type: String },
    fabFileId: { type: String },
    // The chat artifact's type when finalize rendered index.html from it; the single-page GET reports it.
    artifactType: { type: String },
    // Multi-file React publishes only; see PublishSourceSchema in @bike4mind/common.
    reactSiblings: { type: [String], default: undefined },
  },
  { _id: false }
);

const PublishedAddressSubSchema = new Schema(
  {
    tier: { type: String, required: true, enum: ['user', 'project', 'organization'] },
    scopeId: { type: String, required: true },
    slug: { type: String, required: true },
  },
  { _id: false }
);

const PublishedArtifactSchema = new Schema(
  {
    publicId: { type: String, required: true, unique: true },

    // Compound primary key
    tier: { type: String, required: true, enum: ['user', 'project', 'organization'] },
    scopeId: { type: String, required: true },
    slug: { type: String, required: true },
    // Set on an official post, absent otherwise; see PublishedAsSchema in @bike4mind/common.
    publishedAs: { type: String, enum: ['organization'] },
    // Set by the conversion to an official post, and kept after a delete so the address stays reserved.
    // Query through apps/client/server/services/publish/formerAddress.ts.
    previousAddresses: { type: [PublishedAddressSubSchema], default: undefined },

    title: { type: String, required: true, maxlength: 200 },
    description: { type: String, maxlength: 1000 },
    // Link-card image; validated and normalized by parseShareImageUrl (@bike4mind/common) at every write site.
    shareImageUrl: { type: String, maxlength: 2048 },
    // Freeform owner labels. Normalized (trimmed/collapsed/lowercased, deduped, capped) by
    // normalizePublishTags at every write site, so the stored form is canonical and the filter
    // can be a plain equality match. No `index: true` here per the repo's index guidelines - the
    // multikey index is declared with the others at the bottom.
    tags: { type: [String], default: [] },

    visibility: {
      type: String,
      enum: ['private', 'project', 'organization', 'public'],
      default: 'private',
    },
    // The organization an organization-visible user or project page is shared with (organizationAudience.ts).
    organizationId: { type: String, default: null },
    gatedToGroupId: { type: String },
    // See PublishedArtifactSchema in @bike4mind/common. No default, so an ordinary page does not carry the field.
    ownerOnly: { type: Boolean },

    /** The share links minted for this artifact, revoked ones included (a revoked entry is
     *  retained so its token stays claimed and its view count survives). The share-token route
     *  caps the array, pruning the oldest dead entries on each mint; live entries are never
     *  pruned. Live links are the `revokedAt: null` entries whose `expiresAt` is null or in the
     *  future - see `liveShareTokens()`.
     *  Each entry's `_id` is the opaque handle the owner UI revokes by, so unlike the other
     *  subdocuments here this schema keeps its `_id`.
     *
     *  The only representation of a share link: do not add a second copy. Read it through
     *  `shareTokenFilter()` / `liveShareTokens()` below. The owner-facing `shareTokenUpdatedAt`
     *  response field is derived from the newest live entry, not stored. */
    shareTokens: { type: [ShareTokenSubSchema], default: [] },

    /** Optional gate on top of open sharing - see PublishedArtifactAccessGate.
     *  Applies to BOTH share surfaces: `visibility: 'public'` (/p/*) and
     *  share-token links (/a/<token>). */
    accessGate: { type: AccessGateSubSchema, default: null },

    /** Embed allowlist: external https origins permitted to frame this artifact.
     *  Appended to the served `frame-ancestors` CSP. Meaningful ONLY for an open
     *  public artifact (a gated page is no-store and never framed). `undefined`
     *  (not `[]`) when unset so the field is absent rather than an empty array. */
    embedOrigins: { type: [String], default: undefined },

    /** Collaboration gate: who (among viewers) may annotate. Orthogonal to
     *  `visibility` (who may view). Defaults to `none` so existing artifacts
     *  stay read-only until the owner opts in. */
    commentPolicy: {
      type: String,
      enum: ['none', 'open', 'restricted'],
      default: 'none',
    },

    /** Search-engine opt-IN, orthogonal to `visibility` (who may view) the same way
     *  `commentPolicy` is. Default false means EVERY viewer surface is served
     *  `noindex` until the owner explicitly asks to be discoverable, and only ever
     *  takes effect while the artifact is open-public (public AND ungated).
     *  Backfill is deliberately omitted: an absent field reads as falsy, so every
     *  existing row becomes non-indexable on deploy. That is the safe direction -
     *  artifacts published under the old always-indexable behavior opt back IN
     *  rather than staying silently exposed. */
    discoverable: { type: Boolean, default: false },

    /** Owner's opt-in to the in-app Explore gallery, which shows their name and avatar. Separate from
     *  `discoverable`, and like it only true while the page is open-public: every write that leaves
     *  that state, or changes `ownerId`, clears it. Query through exploreListedFilter. */
    listedInExplore: { type: Boolean, default: false },
    /** Who Explore shows a listed page to. Absent reads as `members`; cleared with `listedInExplore`
     *  (UNLISTED_FROM_EXPLORE). Query through explorePublicFilter. */
    exploreAudience: { type: String, enum: ['members', 'everyone'], default: undefined },
    /** Shown to an organization's members in Explore. Independent of `listedInExplore`, and only true while
     *  the page is a Team page (`tier` and `visibility` both `organization`) or a public personal page.
     *  Query through teamListedFilter. */
    listedForTeam: { type: Boolean, default: false },
    /** The organization a personal page is shown to. Means nothing unless `listedForTeam` is on; its members
     *  then open the page without its access gate (teamShare.ts). A Team page uses `scopeId` instead. */
    teamOrganizationId: { type: String, default: undefined },
    exploreStats: { type: ExploreStatsSubSchema, default: undefined },
    reactionCounts: { type: ReactionCountsSubSchema, default: undefined },

    /** Owner's standing permission for agent updates; written only by the session-only agent-permission route. */
    agentUpdatePermission: { type: AgentUpdatePermissionSubSchema, default: null },

    ownerId: { type: String, required: true },
    lastPublishedBy: { type: String },

    source: { type: SourceSubSchema, required: true },

    storageKeyPrefix: { type: String, default: '' },
    indexObjectPath: { type: String, default: null },
    v1ArtifactId: { type: String },
    size: { type: SizeSubSchema, required: true, default: () => ({ totalBytes: 0, fileCount: 0 }) },
    sha256Index: { type: String },
    manifest: { type: [ArtifactFileSubSchema], default: [] },
    declaredApiEndpoints: { type: [String], default: [] },

    /** Body snapshot for reply/fabfile viewer pages (markdown/text). */
    renderedBody: { type: String },
    /** Snapshot of the source reply's citables (reply source only) - see PublishedArtifactSchema
     *  in @bike4mind/common for why this outlives the source Quest. Schemaless (Mixed): citables
     *  carry provider-specific metadata shapes this model has no reason to constrain. */
    citables: { type: [Schema.Types.Mixed], default: undefined },

    publishedAt: { type: Date, default: Date.now },
    previousVersionMeta: { type: VersionMetaSubSchema },
    /** Full version history (oldest -> newest), appended on every publish/revise/
     *  restore. Each entry's bytes are archived at `{storageKeyPrefix}versions/
     *  {sha256Index}.html`. Enables walking across versions + restore-to-any. */
    versions: { type: [VersionMetaSubSchema], default: [] },
    /** See PublishedArtifactThumbnail. Absent until the first render lands. */
    thumbnail: { type: ThumbnailSubSchema, default: undefined },
    viewCount: { type: Number, default: 0, min: 0 },
    /** When a counted view last landed; written with `dailyViews` (recordPublishedArtifactView.ts). */
    lastViewedAt: { type: Date, default: null },
    /** Counted views per UTC day, oldest first, the last DAILY_VIEWS_KEPT days only. No default: one would be written back by a save of a page loaded before its first view. */
    dailyViews: { type: [DailyViewSubSchema], default: undefined },
    /** Authenticated non-owner views for analytics. */
    externalViewCount: { type: Number, default: 0, min: 0 },
    /** Verified non-owner views recorded after page admission; used for gear rewards. */
    verifiedExternalViewCount: { type: Number, default: 0, min: 0 },
    /** Visitor events reported by the artifact (apps/client/server/services/publish/recordArtifactEvent.ts). */
    saveImageCount: { type: Number, default: 0, min: 0 },
    searchCount: { type: Number, default: 0, min: 0 },
    /** Visitor-typed place text, normalized and aggregated; never on the hot serve read. */
    searchTerms: {
      type: [
        new Schema(
          { term: { type: String, required: true }, count: { type: Number, default: 0, min: 0 } },
          { _id: false }
        ),
      ],
      default: undefined,
      select: false,
    },

    /** Concurrency lock for AI revise - set while a revision is in flight,
     *  cleared when it finishes (or expires). Prevents two concurrent revisions
     *  from clobbering each other's version. */
    revisingAt: { type: Date, default: null },

    // Moderation
    moderationStatus: {
      type: String,
      enum: ['active', 'reported', 'taken_down'],
      default: 'active',
    },
    reportCount: { type: Number, default: 0, min: 0 },
    /** `reportCount` when staff last restored the page; see exploreListedFilter. */
    reviewedReportCount: { type: Number, min: 0 },
    takedownReason: { type: String, default: null },

    // Soft-delete markers (default null so the partial unique index applies cleanly)
    deletedAt: { type: Date, default: null },
    deletedBy: { type: String, default: null },
  },
  {
    timestamps: true,
    collection: 'published_artifacts',
    // A share token is an unguessable read capability - strip it from serialized docs so it
    // can never ride along in a full-doc response. Its value is delivered ONLY by the
    // dedicated /share-token endpoint (which reads it via .lean(), bypassing this transform).
    // NOTE: .lean() queries skip this transform, so lean full-doc responses must still
    // exclude it with a projection (see pages/api/publish/artifacts/[id].ts GET).
    toJSON: {
      virtuals: true,
      transform: (_doc, ret: Record<string, unknown>) => {
        // Strip the capability from each entry but KEEP the rest: the owner UI needs the id
        // (to revoke by), the timestamps and the per-link count, and none of those grant read
        // access on their own. Dropping `shareTokens` wholesale instead would leave that UI
        // with nothing to render.
        if (Array.isArray(ret.shareTokens)) {
          ret.shareTokens = (ret.shareTokens as Record<string, unknown>[]).map(({ token: _token, ...rest }) => rest);
        }
        return ret;
      },
    },
    toObject: { virtuals: true },
  }
);

// Indexes (all declared here per MongoDB Index Guidelines)
// Compound primary key, unique among non-deleted rows so a soft-deleted artifact
// does not block re-publishing the same slug.
PublishedArtifactSchema.index(
  { tier: 1, scopeId: 1, slug: 1 },
  { unique: true, partialFilterExpression: { deletedAt: null } }
);
// Former addresses, for the redirect and for refusing to reuse one. Not unique: a conversion is the only writer.
PublishedArtifactSchema.index(
  { 'previousAddresses.scopeId': 1, 'previousAddresses.slug': 1, 'previousAddresses.tier': 1 },
  { partialFilterExpression: { 'previousAddresses.slug': { $type: 'string' } } }
);
// Unguessable share-token lookup for `/a/<shareToken>`. Partial-unique on string-typed
// tokens only: a row with no links has an EMPTY array, so the `shareTokens.token` path does
// not exist on it and it stays out of the index entirely - the same exemption the filter gave
// token-less rows back when this was a scalar. Unique is enforced across documents (a multikey
// index dedupes entries within one document), and covers revoked entries too, which is what
// stops a revoked token from ever being handed out again.
//
// The old `{ shareToken: 1 }` index is dropped by `20260921140000_drop-share-token-scalar`.
PublishedArtifactSchema.index(
  { 'shareTokens.token': 1 },
  { unique: true, partialFilterExpression: { 'shareTokens.token': { $type: 'string' } } }
);
PublishedArtifactSchema.index({ ownerId: 1, deletedAt: 1 }); // a user's published artifacts
PublishedArtifactSchema.index({ visibility: 1, deletedAt: 1 }); // public listing / gate
PublishedArtifactSchema.index({ 'source.kind': 1, 'source.sessionId': 1 }); // reply lookups
PublishedArtifactSchema.index({ 'source.fabFileId': 1 }); // fabfile lookups
// "Is this notebook artifact already published?" drives the publish dialog's
// update-existing-vs-new choice. Scoped by owner so the lookup matches the
// caller's own publication of that artifact.
PublishedArtifactSchema.index({ 'source.artifactId': 1, ownerId: 1, deletedAt: 1 });
// One live page per artifact and owner for pages the v1 publish API creates. Keyed on the marker, not on
// `source.artifactId`, because the web flow legitimately publishes one artifact under several slugs.
PublishedArtifactSchema.index(
  { ownerId: 1, v1ArtifactId: 1 },
  { unique: true, partialFilterExpression: { v1ArtifactId: { $type: 'string' }, deletedAt: null } }
);
PublishedArtifactSchema.index({ publishedAt: -1 }); // recency
PublishedArtifactSchema.index(
  { publishedAt: -1, publicId: 1 },
  { partialFilterExpression: { visibility: 'public', discoverable: true, deletedAt: null } }
); // search sitemap
PublishedArtifactSchema.index(
  { listedInExplore: 1, publishedAt: -1, publicId: 1 },
  { partialFilterExpression: { listedInExplore: true, visibility: 'public', deletedAt: null } }
); // Explore listing, newest first
// Explore's Trending tab, one per period. Most viewed and the reaction lenses sort the listed set in memory.
for (const period of ['day', 'week', 'month'] as const) {
  PublishedArtifactSchema.index(
    { [`exploreStats.${period}.score`]: -1, publishedAt: -1, publicId: 1 },
    { partialFilterExpression: { listedInExplore: true, visibility: 'public', deletedAt: null } }
  );
}
// The same two for the signed-out listing (explorePublicFilter).
const EXPLORE_PUBLIC_INDEX_OPTIONS = {
  partialFilterExpression: {
    exploreAudience: 'everyone',
    listedInExplore: true,
    visibility: 'public',
    deletedAt: null,
  },
};
PublishedArtifactSchema.index({ exploreAudience: 1, publishedAt: -1, publicId: 1 }, EXPLORE_PUBLIC_INDEX_OPTIONS);
for (const period of ['day', 'week', 'month'] as const) {
  PublishedArtifactSchema.index(
    { exploreAudience: 1, [`exploreStats.${period}.score`]: -1, publishedAt: -1, publicId: 1 },
    EXPLORE_PUBLIC_INDEX_OPTIONS
  );
}
PublishedArtifactSchema.index(
  { scopeId: 1, publishedAt: -1, publicId: 1 },
  { partialFilterExpression: { listedForTeam: true, visibility: 'organization', deletedAt: null } }
); // Explore's team listing (teamListedFilter), newest first
PublishedArtifactSchema.index(
  { teamOrganizationId: 1, publishedAt: -1, publicId: 1 },
  { partialFilterExpression: { listedForTeam: true, visibility: 'public', deletedAt: null } }
); // The same for personal pages shown to a team
PublishedArtifactSchema.index({ moderationStatus: 1, reportCount: -1 }); // admin moderation queue
PublishedArtifactSchema.index({ tier: 1, scopeId: 1, deletedAt: 1 }); // org-scope quota aggregation
// Personal and project pages shared with an organization, for that org's members' page list.
PublishedArtifactSchema.index(
  { organizationId: 1, visibility: 1 },
  { partialFilterExpression: { organizationId: { $type: 'string' }, deletedAt: null } }
);
// Multikey over tags[] for the management tab's tag filter, which is owner-scoped - hence the
// ownerId prefix. Its rows+total query applies the filter in a LEADING $match for exactly this
// reason; a narrowing inside a $facet sub-pipeline cannot reach an index at all.
// NOT for the tag-vocabulary lookup: that one matches { ownerId, deletedAt } with no tag predicate,
// which { ownerId: 1, deletedAt: 1 } above serves - and serves better, since deletedAt there does
// not sit behind a multikey field.
PublishedArtifactSchema.index({ ownerId: 1, tags: 1, deletedAt: 1 });

PublishedArtifactSchema.virtual('isDeleted').get(function () {
  return this.deletedAt != null;
});

PublishedArtifactSchema.methods.softDelete = function (deletedBy?: string) {
  this.deletedAt = new Date();
  if (deletedBy) this.deletedBy = deletedBy;
  // The caller deletes the thumbnail objects (deletePublishThumbnails in packages/server-utils);
  // dropping the record too means a later restore shows the generated cover, not a missing image.
  this.thumbnail = undefined;
  return this.save();
};

PublishedArtifactSchema.methods.restore = function () {
  this.deletedAt = null;
  this.deletedBy = null;
  return this.save();
};

/** One entry of `shareTokens`, as a lean read returns it. */
export interface PublishedArtifactShareToken {
  _id?: Types.ObjectId;
  token?: string;
  createdAt?: Date;
  revokedAt?: Date | null;
  expiresAt?: Date | null;
  viewCount?: number;
  lastViewedAt?: Date | null;
}

/** The share-link-bearing shape both readers below accept, lean or hydrated. */
export interface ShareTokenBearing {
  shareTokens?: PublishedArtifactShareToken[] | null;
}

/**
 * The query filter that resolves a live artifact by share token.
 *
 * The single definition every share-token reader must use - the serve route, the gate POST
 * handlers and `findByShareToken` below all build their query from here, so the revocation
 * semantics cannot drift between them.
 *
 * The `$elemMatch` is load-bearing: token and the liveness clauses must be pinned to the SAME
 * entry, or a revoked or expired link would resolve on the strength of a still-live sibling.
 *
 * Callers still add their own `deletedAt: null`, since this is only the token half.
 */
export function shareTokenFilter(shareToken: string): Record<string, unknown> {
  return {
    // Repeats the partial filter of the `shareTokens.token` index: the planner only uses a partial
    // index when the query implies its filter, and neither the `$elemMatch` nor a bare equality does.
    'shareTokens.token': { $type: 'string', $eq: shareToken },
    shareTokens: { $elemMatch: { token: shareToken, ...liveShareTokenMatch() } },
  };
}

/**
 * The `$elemMatch` clauses that make one `shareTokens` entry live: not revoked and not expired.
 * Must stay in sync with `liveShareTokens()`. `expiresAt: null` also matches a missing field.
 */
export function liveShareTokenMatch(now: Date = new Date()): Record<string, unknown> {
  return { revokedAt: null, $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] };
}

/**
 * The live links on an artifact, newest last.
 *
 * Newest LAST is the array's own append order and callers depend on it: the route's single-link
 * response fields all derive from the last element.
 */
export function liveShareTokens(artifact: ShareTokenBearing, now: Date = new Date()): PublishedArtifactShareToken[] {
  return (artifact.shareTokens ?? []).filter(
    entry => !!entry?.token && !entry.revokedAt && (!entry.expiresAt || entry.expiresAt > now)
  );
}

export const PublishedArtifact: Model<IPublishedArtifactDocument> =
  (mongoose.models.PublishedArtifact as mongoose.Model<IPublishedArtifactDocument>) ||
  model<IPublishedArtifactDocument>('PublishedArtifact', PublishedArtifactSchema);

/**
 * Store a rendered thumbnail, but only while `thumbnail.versionId` is still the artifact's current
 * version: a render that finishes after a newer publish (or a delete) must not overwrite the
 * record. Returns null when nothing matched - the caller then owns the orphaned object - and
 * otherwise the key of the thumbnail this one replaced, if any, so the caller can delete it.
 */
export async function recordPublishedArtifactThumbnail(
  publicId: string,
  thumbnail: PublishedArtifactThumbnail
): Promise<{ replacedKey: string | null } | null> {
  const before = await PublishedArtifact.findOneAndUpdate(
    { publicId, deletedAt: null, sha256Index: thumbnail.versionId },
    { $set: { thumbnail } },
    { returnDocument: 'before', projection: { thumbnail: 1 } }
  ).lean<{ thumbnail?: PublishedArtifactThumbnail | null } | null>();
  if (!before) return null;
  const replacedKey = before.thumbnail?.key;
  return { replacedKey: replacedKey && replacedKey !== thumbnail.key ? replacedKey : null };
}

/** Pages published under a person's own name. Official posts belong to the org and outlive their author. */
export const PERSONAL_PUBLICATION_FILTER = { publishedAs: { $ne: 'organization' as const } };

export class PublishedArtifactRepository extends BaseRepository<IPublishedArtifactDocument> {
  constructor(model: Model<IPublishedArtifactDocument>) {
    super(model);
  }

  /** Live artifacts awaiting a moderation decision: the admin list's `status=reported` view. */
  async countReported(options: { limit?: number } = {}): Promise<number> {
    return this.model
      .countDocuments({ moderationStatus: 'reported', deletedAt: null }, { limit: options.limit })
      .exec();
  }

  async findByPublicId(publicId: string) {
    return this.findOne({ publicId, deletedAt: null });
  }

  /**
   * Hand every page `fromUserId` owns in an organization's namespace, soft-deleted ones included,
   * to `toUserId`. Returns how many moved. Clears the Explore listing: the new owner has not agreed to it.
   * Official posts stay put: they belong to the org, and `ownerId` is their author. So do owner-only pages,
   * which no one but their owner may open.
   */
  async transferOrgTierOwnership(organizationId: string, fromUserId: string, toUserId: string): Promise<number> {
    const result = await this.model.updateMany(
      {
        tier: 'organization',
        scopeId: organizationId,
        ownerId: fromUserId,
        ownerOnly: { $ne: true },
        ...PERSONAL_PUBLICATION_FILTER,
      },
      { $set: { ownerId: toUserId, ...UNLISTED_FROM_EXPLORE } },
      { runValidators: true }
    );
    return result.modifiedCount;
  }

  /**
   * Resolve a live artifact by its no-sign-in share token, in either storage shape.
   * The matching rules (and why they are what they are) live on `shareTokenFilter`.
   * Callers needing a lean read build the same filter from it directly.
   */
  async findByShareToken(shareToken: string) {
    if (!shareToken) return null;
    return this.findOne({ deletedAt: null, ...shareTokenFilter(shareToken) });
  }

  /** Look up by the compound key, non-deleted only. */
  async findByKey(tier: string, scopeId: string, slug: string) {
    return this.findOne({ tier, scopeId, slug, deletedAt: null });
  }

  async findActive(filter: Record<string, unknown> = {}) {
    return this.find({ ...filter, deletedAt: null });
  }

  async findByOwner(ownerId: string, filter: Record<string, unknown> = {}) {
    return this.find({ ...filter, ownerId, deletedAt: null });
  }

  async softDeleteByPublicId(publicId: string, deletedBy?: string): Promise<boolean> {
    const query = this.model.findOne({ publicId, deletedAt: null });
    // Only attach an explicit session when one is set; .session(null) overrides
    // transactionAsyncLocalStorage propagation and silently breaks atomicity.
    if (this._txn) {
      query.session(this._txn);
    }
    const doc = await query;
    if (!doc) return false;
    await doc.softDelete(deletedBy);
    return true;
  }
}

export const publishedArtifactRepository = new PublishedArtifactRepository(PublishedArtifact);
export default PublishedArtifact;
