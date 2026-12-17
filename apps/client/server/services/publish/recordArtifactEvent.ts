import { PUBLISHED_SEARCH_TERMS_CAP, type PublishedArtifactEventName } from '@bike4mind/common';
import { PublishedArtifact } from '@bike4mind/database/models/content/PublishedArtifactModel';
import { recordPublishedArtifactView } from '@bike4mind/database/models/content/recordPublishedArtifactView';

const LAST_TERM_SLOT = `searchTerms.${PUBLISHED_SEARCH_TERMS_CAP - 1}`;

/**
 * Count one visitor event on a live page. `term` must already be normalized (normalizeSearchTerm).
 * Call only after admitting the viewer and excluding the owner and crawlers.
 */
export async function recordArtifactEvent(
  publicId: string,
  name: PublishedArtifactEventName,
  term?: string | null
): Promise<void> {
  const live = { publicId, deletedAt: null };
  if (name === 'save_image') {
    await PublishedArtifact.updateOne(live, { $inc: { saveImageCount: 1 } }, { runValidators: true });
    return;
  }
  if (!term) {
    await PublishedArtifact.updateOne(live, { $inc: { searchCount: 1 } }, { runValidators: true });
    return;
  }

  const bumpExisting = () =>
    PublishedArtifact.updateOne(
      { ...live, 'searchTerms.term': term },
      { $inc: { searchCount: 1, 'searchTerms.$.count': 1 } },
      { runValidators: true }
    );
  if ((await bumpExisting()).modifiedCount > 0) return;

  const pushed = await PublishedArtifact.updateOne(
    { ...live, 'searchTerms.term': { $ne: term }, [LAST_TERM_SLOT]: { $exists: false } },
    { $inc: { searchCount: 1 }, $push: { searchTerms: { term, count: 1 } } },
    { runValidators: true }
  );
  if (pushed.modifiedCount > 0) return;

  // A concurrent request may have pushed the same term between the two writes; otherwise the cap is full.
  if ((await bumpExisting()).modifiedCount > 0) return;
  await PublishedArtifact.updateOne(live, { $inc: { searchCount: 1 } }, { runValidators: true });
}

/** Count one page view the widget reported. Same preconditions as recordArtifactEvent. */
export async function recordPageView(publicId: string): Promise<void> {
  await recordPublishedArtifactView({ publicId, deletedAt: null }, { inc: { viewCount: 1 } });
}
