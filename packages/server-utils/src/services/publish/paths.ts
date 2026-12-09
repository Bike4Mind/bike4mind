import { SCOPE_URL_PREFIX, type PublishScopeTier, type PublishSourceKind } from '@bike4mind/common';

/**
 * Canonical S3 key prefix for a published bundle: `{tier}/{scopeId}/{slug}/`.
 * Drafts live under `drafts/{draftId}/` until finalize promotes them here.
 */
export function buildPublishS3KeyPrefix(tier: PublishScopeTier, scopeId: string, slug: string): string {
  return `${tier}/${scopeId}/${slug}/`;
}

/** Public URL path for a bundle artifact, e.g. `/p/u/{scopeId}/{slug}`. */
export function buildPublishUrlPath(tier: PublishScopeTier, scopeId: string, slug: string): string {
  return `${SCOPE_URL_PREFIX[tier]}/${scopeId}/${slug}`;
}

/** The canonical page path: replies and files live at `/p/r|f/{publicId}`, bundles at their scope path. */
export function canonicalPublishPath(a: {
  publicId: string;
  tier: PublishScopeTier;
  scopeId: string;
  slug: string;
  sourceKind: PublishSourceKind;
}): string {
  if (a.sourceKind === 'reply') return `/p/r/${a.publicId}`;
  if (a.sourceKind === 'fabfile') return `/p/f/${a.publicId}`;
  return buildPublishUrlPath(a.tier, a.scopeId, a.slug);
}
