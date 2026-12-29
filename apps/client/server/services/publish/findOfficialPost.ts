import { PublishedArtifact } from '@bike4mind/database/models/content/PublishedArtifactModel';
import type { CommentPolicy } from '@bike4mind/common';
import { findConvertedPostOfArtifact, resolveAddressUse } from './formerAddress';
import { officialScopeId } from './officialPublication';
import { mayPublishAsOrganization } from './publicationControl';

export type OfficialPostSettings = {
  publicId: string;
  commentPolicy: CommentPolicy;
  discoverable: boolean;
};

/** An artifact's post is found by its address, or by its source once converted; a reply's by its message. */
export type OfficialPostSource = { slug: string; artifactId?: string } | { messageId: string };

type StoredPost = { publicId: string; commentPolicy?: CommentPolicy; discoverable?: boolean };

const findLivePost = (filter: Record<string, string>) =>
  PublishedArtifact.findOne({ deletedAt: null, tier: 'organization', publishedAs: 'organization', ...filter })
    .sort({ publishedAt: -1 })
    .select('publicId commentPolicy discoverable')
    .lean<StoredPost | null>();

/**
 * The live official post that publishing this source as the organization again would update, or null when that
 * would make a new one. Must match what a publish updates: a bundle republishes whatever official post holds the
 * address, whoever wrote it, or else the caller's converted post of the artifact (publishBundle),
 * while a reply updates only the caller's own post (settlePublication).
 * Null for anyone who may not publish as the organization.
 */
export async function findOfficialPost(input: {
  organizationId: string;
  userId: string;
  source: OfficialPostSource;
}): Promise<OfficialPostSettings | null> {
  const { userId, source } = input;
  const scopeId = officialScopeId({ publishedAs: 'organization', scopeId: input.organizationId });
  if (!(await mayPublishAsOrganization(scopeId, userId))) return null;

  // A converted post that left this address takes the publish aimed at it, whoever wrote it (resolveBundleTarget).
  const use =
    'slug' in source
      ? await resolveAddressUse({ tier: 'organization', scopeId, slug: source.slug }, source)
      : undefined;
  let post = await findLivePost({
    scopeId,
    ...(use?.kind === 'moved'
      ? { publicId: use.post.publicId }
      : 'slug' in source
        ? { slug: source.slug }
        : { ownerId: userId, 'source.kind': 'reply', 'source.messageId': source.messageId }),
  });
  if (!post && 'slug' in source && source.artifactId) {
    const converted = await findConvertedPostOfArtifact({
      organizationId: scopeId,
      ownerId: userId,
      artifactId: source.artifactId,
    });
    post = converted && (await findLivePost({ scopeId, publicId: converted.publicId }));
  }
  if (!post) return null;
  return {
    publicId: post.publicId,
    commentPolicy: post.commentPolicy ?? 'none',
    discoverable: !!post.discoverable,
  };
}
