import { isAxiosError } from 'axios';
import type { ExploreAddPagesRequest, ExploreSuggestionReview } from '@bike4mind/common';
import { isAudienceChangedError } from '@client/app/hooks/data/explore';
import { fetchSuggestionReview } from '@client/app/hooks/data/exploreSuggestions';
import { findPublishedByArtifact, publishArtifactBundle, toArtifactSharePath } from '@client/app/utils/publishApi';

export type PublishedPage = { publicId: string; url: string };

/** How one press of Publish ended. `reason` is what the server said when it refused. */
export type PublishOutcome =
  | { kind: 'listed'; page: PublishedPage }
  /** Published, but Explore does not show it. */
  | { kind: 'unlisted'; page: PublishedPage; audienceChanged: boolean; reason: string | null }
  /** Something the owner confirmed is no longer true. Nothing was published. */
  | { kind: 'changed'; what: 'artifact' | 'audience'; current: ExploreSuggestionReview }
  /** It was shared, published, moved or deleted meanwhile. */
  | { kind: 'gone' }
  | { kind: 'failed'; stillPrivate: boolean; reason: string | null };

type AddToExplore = (input: ExploreAddPagesRequest) => Promise<number>;

const REFUSAL_STATUSES = new Set([403, 429]);
/** The gateway answered for a server that may still be at work. */
const GATEWAY_STATUSES = new Set([502, 503, 504]);

type ErrorBody = { error?: unknown; violations?: Array<{ message?: unknown }> } | undefined;

/** A refusal (a new account, a used-up publish allowance, content a page cannot have) says itself what to do. */
export function refusalReason(error: unknown): string | null {
  if (!isAxiosError<ErrorBody>(error)) return null;
  const violation = error.response?.status === 422 ? error.response.data?.violations?.[0]?.message : undefined;
  if (typeof violation === 'string') return violation;
  const reason = error.response?.data?.error;
  return REFUSAL_STATUSES.has(error.response?.status ?? 0) && typeof reason === 'string' ? reason : null;
}

/** Nobody said how the request ended, so a page can still appear after a check finds none. */
const isUnanswered = (error: unknown) =>
  isAxiosError(error) && (!error.response || GATEWAY_STATUSES.has(error.response.status));

const isNotFound = (error: unknown) => isAxiosError(error) && error.response?.status === 404;

const sortedFiles = ({ files = {} }: ExploreSuggestionReview) =>
  JSON.stringify(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)));

/** Whether publishing `current` would put out what the owner saw in `shown`: its title, content and files. */
const isSameArtifact = (shown: ExploreSuggestionReview, current: ExploreSuggestionReview) =>
  shown.version === current.version &&
  shown.title === current.title &&
  shown.content === current.content &&
  sortedFiles(shown) === sortedFiles(current);

/** Lists a published page in Explore, for the audience its owner was shown. */
export async function listPublished(
  page: PublishedPage,
  audience: ExploreSuggestionReview['audience'],
  addToExplore: AddToExplore
): Promise<Extract<PublishOutcome, { kind: 'listed' | 'unlisted' }>> {
  try {
    if ((await addToExplore({ publicIds: [page.publicId], audience })) > 0) return { kind: 'listed', page };
    return { kind: 'unlisted', page, audienceChanged: false, reason: null };
  } catch (error) {
    return { kind: 'unlisted', page, audienceChanged: isAudienceChangedError(error), reason: refusalReason(error) };
  }
}

/** A failed request does not say whether the page was made: the answer can be what got lost. */
async function pageAfterFailure(artifactId: string): Promise<PublishedPage | 'private' | 'unknown'> {
  try {
    await fetchSuggestionReview(artifactId);
    return 'private';
  } catch {
    const page = await findPublishedByArtifact(artifactId);
    return page ? { publicId: page.publicId, url: toArtifactSharePath(page.tier, page.scopeId, page.slug) } : 'unknown';
  }
}

/**
 * Publishes the version its owner looked over, then lists it in Explore. It reads the artifact again first, and
 * stops when the content or the audience is not what they confirmed. The page is made from `shown`, so a change
 * after that read is not published either. `mayBeOut` says an earlier try ended without an answer: a page it made
 * is listed instead of making another.
 */
export async function publishReviewed(
  shown: ExploreSuggestionReview,
  userId: string,
  addToExplore: AddToExplore,
  mayBeOut = false
): Promise<PublishOutcome> {
  let current: ExploreSuggestionReview;
  try {
    current = await fetchSuggestionReview(shown.artifactId);
  } catch (error) {
    if (mayBeOut) {
      const earlier = await pageAfterFailure(shown.artifactId);
      return typeof earlier === 'string'
        ? { kind: 'failed', stillPrivate: false, reason: null }
        : listPublished(earlier, shown.audience, addToExplore);
    }
    return isNotFound(error) ? { kind: 'gone' } : { kind: 'failed', stillPrivate: true, reason: null };
  }
  if (!isSameArtifact(shown, current)) return { kind: 'changed', what: 'artifact', current };
  if (shown.audience !== current.audience) return { kind: 'changed', what: 'audience', current };

  let page: PublishedPage;
  try {
    page = await publishArtifactBundle({
      artifactId: shown.artifactId,
      type: shown.type,
      content: shown.content,
      reactFiles: shown.files,
      title: shown.title,
      userId,
      visibility: 'public',
    });
  } catch (error) {
    const after = await pageAfterFailure(shown.artifactId);
    if (typeof after === 'string') {
      return {
        kind: 'failed',
        stillPrivate: after === 'private' && !isUnanswered(error),
        reason: refusalReason(error),
      };
    }
    page = after;
  }
  return listPublished(page, shown.audience, addToExplore);
}
