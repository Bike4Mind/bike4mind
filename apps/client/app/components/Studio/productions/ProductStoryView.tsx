import { useQueries } from '@tanstack/react-query';
import { Chip, Stack, Typography } from '@mui/joy';
import {
  STUDIO_COMPOSITION_TEMPLATE_DEFINITIONS,
  type StudioCompositionResponse,
  type StudioReviewStatus,
} from '@bike4mind/common';
import { fabFileKeys } from '@client/app/hooks/data/fabFileKeys';
import { getFabFileByIdFromServer } from '@client/app/utils/filesAPICalls';
import { StudioPanel, StudioSectionLabel } from '../design/StudioPanel';

const REVIEW_LABELS: Record<StudioReviewStatus, string> = {
  needs_review: 'Needs review',
  approved: 'Approved',
  rejected: 'Rejected',
};

const REVIEW_COLORS: Record<StudioReviewStatus, 'warning' | 'success' | 'danger'> = {
  needs_review: 'warning',
  approved: 'success',
  rejected: 'danger',
};

const SOCIAL_PLATFORMS = [
  ['x', 'X'],
  ['linkedin', 'LinkedIn'],
  ['instagram', 'Instagram'],
  ['tiktok', 'TikTok'],
] as const;

/** Playable URLs for the deliverable and poster files, through the per-file cache the Library already fills. */
const useFileUrls = (fileIds: readonly string[]) => {
  const urls = useQueries({
    queries: fileIds.map(id => ({
      queryKey: fabFileKeys.doc(id),
      queryFn: () => getFabFileByIdFromServer(id),
    })),
    combine: results => results.map(result => result.data?.presignedUrl ?? result.data?.fileUrl),
  });
  return new Map(fileIds.map((id, index) => [id, urls[index]]));
};

/** A `product_story` Production, read-only: the web never edits one; review and redo happen in Desktop. */
const ProductStoryView = ({ composition }: { composition: StudioCompositionResponse }) => {
  const deliverables = composition.deliverables ?? [];
  const urls = useFileUrls(
    deliverables.flatMap(({ fileId, posterFileId }) => (posterFileId ? [fileId, posterFileId] : [fileId]))
  );
  const { review, socialCopy } = composition;

  return (
    <StudioPanel testId="product-story-view">
      <Stack spacing={2}>
        <Stack spacing={0.5}>
          <Typography level="body-xs">{STUDIO_COMPOSITION_TEMPLATE_DEFINITIONS.product_story.label}</Typography>
          <Typography level="h3">{composition.title}</Typography>
          {review && (
            <Chip
              size="sm"
              variant="soft"
              color={REVIEW_COLORS[review.status]}
              sx={{ alignSelf: 'flex-start' }}
              data-testid="product-story-review-chip"
            >
              {REVIEW_LABELS[review.status]}
            </Chip>
          )}
        </Stack>
        <Stack direction="row" spacing={2} flexWrap="wrap" useFlexGap>
          {deliverables.map(({ aspectRatio, fileId, posterFileId }) => {
            const url = urls.get(fileId);
            if (!url) return null;
            return (
              <Stack key={fileId} spacing={0.5}>
                <StudioSectionLabel>{aspectRatio}</StudioSectionLabel>
                <video
                  aria-label={`${aspectRatio} cut`}
                  controls
                  preload="metadata"
                  src={url}
                  poster={posterFileId ? urls.get(posterFileId) : undefined}
                  style={{ maxWidth: '100%', maxHeight: '420px' }}
                  data-testid={`product-story-deliverable-${aspectRatio.replace(':', 'x')}`}
                />
              </Stack>
            );
          })}
        </Stack>
        {SOCIAL_PLATFORMS.map(([key, label]) => {
          const copy = socialCopy?.[key];
          if (!copy) return null;
          return (
            <Stack key={key} spacing={0.5}>
              <StudioSectionLabel>{label}</StudioSectionLabel>
              <Typography level="body-sm" sx={{ whiteSpace: 'pre-wrap' }} data-testid={`product-story-copy-${key}`}>
                {copy}
              </Typography>
            </Stack>
          );
        })}
        <Typography level="body-xs">Review this draft in Bike4Mind Desktop.</Typography>
      </Stack>
    </StudioPanel>
  );
};

export default ProductStoryView;
