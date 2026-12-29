import {
  EXPLORE_ADD_PAGES_MAX,
  EXPLORE_AUDIENCE_CHANGED,
  type ExploreAddablePage,
  type ExploreAddablePagesResponse,
  type ExploreAddPagesRequest,
  type ExploreAudience,
} from '@bike4mind/common';
import { PublishedArtifact } from '@bike4mind/database/models/content/PublishedArtifactModel';
import { Logger } from '@bike4mind/observability';
import { exploreAddableFilter } from '@bike4mind/database/models/content/exploreListedFilter';
import { recordExploreListingChange } from '@bike4mind/server-utils/services/publish/exploreListingLog';
import { ConflictError } from '@bike4mind/server-utils/utils/errors';
import type { assertOutboundActionAllowed } from '@server/auth/assertOutboundActionAllowed';
import { isExplorePublicOpen } from './exploreAccess';
import { explorePagePath } from './listExplorePages';
import { displayReplyTitle } from './plainTitle';
import { ownerLivePublicationsFilter } from './publicationControl';
import { consumePublishAction } from './publishRateLimit';
import { signExploreThumbnailUrl } from './thumbnailUrl';

type AddablePageDoc = Parameters<typeof explorePagePath>[0] &
  Parameters<typeof signExploreThumbnailUrl>[0] & {
    title?: string;
    renderedBody?: string;
    publishedAt?: Date;
    viewCount?: number;
  };

const PAGE_FIELDS =
  'publicId tier scopeId slug title source.kind renderedBody publishedAt viewCount sha256Index thumbnail';
const WRITE_CONCURRENCY = 10;

/** The owner's own public pages that are not in Explore. Official posts belong to their organization. */
async function addablePagesFilter(ownerId: string): Promise<Record<string, unknown>> {
  return { $and: [exploreAddableFilter(), await ownerLivePublicationsFilter(ownerId)] };
}

/** Who Explore shows a newly added page to. */
export const currentAudience = async (): Promise<ExploreAudience> =>
  (await isExplorePublicOpen()) ? 'everyone' : 'members';

export async function countAddablePages(ownerId: string): Promise<number> {
  // Never more than the picker lists.
  return PublishedArtifact.countDocuments(await addablePagesFilter(ownerId), { limit: EXPLORE_ADD_PAGES_MAX });
}

async function toAddablePage(page: AddablePageDoc): Promise<ExploreAddablePage> {
  const title = page.title ?? '';
  const thumbnailUrl = await signExploreThumbnailUrl(page);
  return {
    publicId: page.publicId,
    url: explorePagePath(page),
    title: page.source?.kind === 'reply' ? displayReplyTitle(title, page.renderedBody ?? '') : title,
    publishedAt: (page.publishedAt ?? new Date(0)).toISOString(),
    viewCount: page.viewCount ?? 0,
    ...(thumbnailUrl ? { thumbnailUrl } : {}),
  };
}

export async function listAddablePages(ownerId: string): Promise<ExploreAddablePagesResponse> {
  const [audience, pages] = await Promise.all([
    currentAudience(),
    addablePagesFilter(ownerId).then(filter =>
      PublishedArtifact.find(filter)
        .sort({ publishedAt: -1, publicId: 1 })
        .limit(EXPLORE_ADD_PAGES_MAX)
        .select(PAGE_FIELDS)
        .lean<AddablePageDoc[]>()
    ),
  ]);
  return { pages: await Promise.all(pages.map(toAddablePage)), audience };
}

/**
 * Lists the pages the owner picked, for the audience they were told, and returns how many that added. The
 * bulk form of the PATCH that sets `listedInExplore`, so it takes the same trust gate and one publish action,
 * and logs each page. The filter is part of every write, so a page that stopped being eligible is skipped.
 */
export async function addPagesToExplore(
  user: { id: string } & NonNullable<Parameters<typeof assertOutboundActionAllowed>[0]>,
  { publicIds, audience }: ExploreAddPagesRequest,
  request?: Parameters<typeof assertOutboundActionAllowed>[1]
): Promise<number> {
  if (audience !== (await currentAudience())) {
    throw new ConflictError('Who can see pages in Explore changed. Check it and try again.', {
      code: EXPLORE_AUDIENCE_CHANGED,
    });
  }
  const userId = String(user.id);
  const eligible = await addablePagesFilter(userId);
  const picked = await PublishedArtifact.find({ $and: [{ publicId: { $in: publicIds } }, eligible] })
    .select('publicId')
    .lean<Array<{ publicId: string }>>();
  if (picked.length === 0) return 0;
  const { assertOutboundActionAllowed: assertAllowed } = await import('@server/auth/assertOutboundActionAllowed');
  await assertAllowed(user, request);
  const action = await consumePublishAction(user);

  const addPage = async (publicId: string): Promise<boolean> => {
    // One write per page, not updateMany: the log must name exactly the pages this call added.
    const { modifiedCount } = await PublishedArtifact.updateOne(
      { $and: [{ publicId }, eligible] },
      { $set: { listedInExplore: true, exploreAudience: audience } },
      { runValidators: true }
    );
    if (modifiedCount === 0) return false;
    await recordExploreListingChange({ publicId, change: 'added', reason: 'owner', userId });
    return true;
  };

  let added = 0;
  let failure: PromiseRejectedResult | undefined;
  for (let start = 0; start < picked.length && !failure; start += WRITE_CONCURRENCY) {
    const batch = picked.slice(start, start + WRITE_CONCURRENCY);
    const results = await Promise.allSettled(batch.map(({ publicId }) => addPage(publicId)));
    added += results.filter(result => result.status === 'fulfilled' && result.value).length;
    failure = results.find(result => result.status === 'rejected');
  }
  if (added === 0) await action.refund();
  // Pages already added stay added, so the owner is told that number rather than that nothing happened.
  if (failure && added === 0) throw failure.reason;
  if (failure) {
    Logger.error('Explore: stopped adding pages after a failed write', {
      userId,
      added,
      picked: picked.length,
      error: failure.reason,
    });
  }
  return added;
}
