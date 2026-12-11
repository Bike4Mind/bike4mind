import { useQueries } from '@tanstack/react-query';
import { Chip, Stack, Typography } from '@mui/joy';
import {
  STUDIO_COMPOSITION_TEMPLATE_DEFINITIONS,
  type StudioCompositionResponse,
  type StudioDeliverable,
  type StudioImageDeliverable,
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

const aspectTestId = (aspectRatio: string) => aspectRatio.replace(':', 'x');

const isImage = (deliverable: StudioDeliverable): deliverable is StudioImageDeliverable => deliverable.kind === 'image';

const STILL_STYLE = { display: 'block', width: '240px', maxWidth: '100%', borderRadius: '8px' } as const;

/**
 * An image or carousel draft's stills. Frames with an order are the carousel, a numbered strip in that order;
 * the rest are single-image tiles, 1:1 before 4:5.
 */
const StillDeliverables = ({
  stills,
  urls,
}: {
  stills: readonly StudioImageDeliverable[];
  urls: ReadonlyMap<string, string | undefined>;
}) => {
  const frames = stills
    .filter(still => still.order !== undefined)
    .sort((left, right) => (left.order ?? 0) - (right.order ?? 0));
  const singles = stills
    .filter(still => still.order === undefined)
    .sort((left, right) => Number(left.aspectRatio !== '1:1') - Number(right.aspectRatio !== '1:1'));

  return (
    <>
      {singles.length > 0 && (
        <Stack direction="row" spacing={2} flexWrap="wrap" useFlexGap>
          {singles.map(({ aspectRatio, fileId }) => {
            const url = urls.get(fileId);
            if (!url) return null;
            return (
              <Stack key={fileId} spacing={0.5} data-testid={`product-story-image-tile-${aspectTestId(aspectRatio)}`}>
                <StudioSectionLabel>{aspectRatio}</StudioSectionLabel>
                <img src={url} alt={`${aspectRatio} image`} style={STILL_STYLE} />
              </Stack>
            );
          })}
        </Stack>
      )}
      {frames.length > 0 && (
        <Stack direction="row" spacing={2} sx={{ overflowX: 'auto', pb: 0.5 }} data-testid="product-story-carousel">
          {frames.map(({ fileId }, index) => {
            const url = urls.get(fileId);
            const label = `Frame ${index + 1} of ${frames.length}`;
            return (
              <Stack
                key={fileId}
                spacing={0.5}
                sx={{ flex: '0 0 auto' }}
                data-testid={`product-story-carousel-frame-${index + 1}`}
              >
                <StudioSectionLabel>{label}</StudioSectionLabel>
                {url && <img src={url} alt={label} style={STILL_STYLE} />}
              </Stack>
            );
          })}
        </Stack>
      )}
    </>
  );
};

/** A `product_story` Production, read-only: the web never edits one; review and redo happen in Desktop. */
const ProductStoryView = ({ composition }: { composition: StudioCompositionResponse }) => {
  const deliverables = composition.deliverables ?? [];
  const videos = deliverables.filter(deliverable => !isImage(deliverable));
  const stills = deliverables.filter(isImage);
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
          {videos.map(({ aspectRatio, fileId, posterFileId }) => {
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
                  data-testid={`product-story-deliverable-${aspectTestId(aspectRatio)}`}
                />
              </Stack>
            );
          })}
        </Stack>
        {stills.length > 0 && <StillDeliverables stills={stills} urls={urls} />}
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
