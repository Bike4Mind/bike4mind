import type { PublishedAddress, PublishedAs } from '@bike4mind/common';
import { PublishedArtifact } from '@bike4mind/database/models/content/PublishedArtifactModel';

/**
 * Former addresses: where a page lived before it was converted into an official post. A former address redirects to
 * the post while the post is served, and stays reserved for good, so every path that writes a page checks it here.
 */

export interface ConvertedPost extends PublishedAddress {
  publicId: string;
  ownerId: string;
  publishedAs: PublishedAs | null | undefined;
  source?: { artifactId?: string };
  deletedAt?: Date | null;
}

const sameAddress = (a: PublishedAddress, b: PublishedAddress) =>
  a.tier === b.tier && a.scopeId === b.scopeId && a.slug === b.slug;

/**
 * Converted posts recorded against this address, deleted ones included: an unpublished post still holds it. The slug
 * repeats as a dotted path because that is what lets the query use the partial index.
 */
function findConvertedPosts({ tier, scopeId, slug }: PublishedAddress): Promise<ConvertedPost[]> {
  return PublishedArtifact.find({
    previousAddresses: { $elemMatch: { tier, scopeId, slug } },
    'previousAddresses.slug': slug,
  })
    .select('publicId tier scopeId slug ownerId publishedAs source.artifactId deletedAt')
    .lean<ConvertedPost[]>();
}

/** The post that moved away from this address, or null. A Team page converted in place never left its address. */
export async function findPostByFormerAddress(address: PublishedAddress): Promise<ConvertedPost | null> {
  const posts = await findConvertedPosts(address);
  return posts.find(post => !sameAddress(post, address)) ?? null;
}

/**
 * Pages converted from the caller's own space, for the paths that find a page by its source instead of its address.
 * Pair it with `ownerId` and the source.
 */
export const convertedFromUserSpace = (userId: string) => ({
  publishedAs: 'organization' as const,
  previousAddresses: { $elemMatch: { tier: 'user' as const, scopeId: userId } },
});

/** Pages converted from any address of the owner's. Pair it with `ownerId` and the source. */
export const CONVERTED_PAGES = { publishedAs: 'organization', 'previousAddresses.0': { $exists: true } } as const;

/**
 * The live post the owner converted from this artifact, wherever it moved to. A conversion allows one per
 * organization.
 */
export function findConvertedPostOfArtifact(input: {
  organizationId: string;
  ownerId: string;
  artifactId: string;
}): Promise<ConvertedPost | null> {
  return PublishedArtifact.findOne({
    'source.artifactId': input.artifactId,
    ownerId: input.ownerId,
    ...CONVERTED_PAGES,
    scopeId: input.organizationId,
    deletedAt: null,
  })
    .select('publicId tier scopeId slug ownerId publishedAs source.artifactId deletedAt')
    .lean<ConvertedPost | null>();
}

export type AddressUse =
  /** No converted post is involved; the address follows the ordinary rules. */
  | { kind: 'ordinary' }
  /** An update from the source the post was made from: write it to the post. */
  | { kind: 'moved'; post: ConvertedPost }
  /** Held by a post this publish does not update. */
  | { kind: 'reserved' };

/** How a publish aimed at `address` must treat it. The caller still checks the right to write the post. */
export async function resolveAddressUse(
  address: PublishedAddress,
  source: { artifactId?: string } | undefined
): Promise<AddressUse> {
  const posts = await findConvertedPosts(address);
  const post = posts.find(
    candidate => !candidate.deletedAt && (candidate.source?.artifactId ?? null) === (source?.artifactId ?? null)
  );
  if (post) return { kind: 'moved', post };
  return posts.some(candidate => !sameAddress(candidate, address)) ? { kind: 'reserved' } : { kind: 'ordinary' };
}
