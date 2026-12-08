import type { KeyboardEvent, MouseEvent, PointerEvent } from 'react';
import Box from '@mui/joy/Box';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import { reviewStatusDetail, reviewStatusLabel, type ReviewStatus } from '@shared/reviewStatus';
import { openInSystemBrowser } from '../prLinks';
import { REVIEW_SEAL } from './statePalette';

/** The review on GitHub when there is one, else the PR it is about. */
function reviewPageUrl(review: ReviewStatus): string {
  return ('url' in review && review.url) || review.pr.url;
}

function ReviewCard({ review }: { review: ReviewStatus }) {
  return (
    <Box sx={{ maxWidth: 260 }}>
      <Typography level="title-sm">{reviewStatusLabel(review)}</Typography>
      <Typography level="body-xs" sx={{ mt: 0.25 }}>
        {reviewStatusDetail(review)}
      </Typography>
      <Typography level="body-xs" textColor="text.tertiary" sx={{ mt: 0.5 }}>
        {`${review.pr.owner}/${review.pr.repo}#${review.pr.number} - click to open on GitHub`}
      </Typography>
    </Box>
  );
}

/** Keeps a click on the seal from also selecting the sprite, note or row it sits on. */
const stop = (event: MouseEvent | PointerEvent | KeyboardEvent) => event.stopPropagation();

function openReview(event: MouseEvent, review: ReviewStatus): void {
  event.stopPropagation();
  openInSystemBrowser(reviewPageUrl(review));
}

/**
 * A review sub-session's round seal: what GitHub has from it, not what it said. Hover or focus shows
 * a card spelling the state out; a click opens the review (or the PR) in the system browser. Sized
 * in em, so it follows the plate or note it sits in.
 */
export function ReviewSeal({
  review,
  testId,
  size = '1.15em',
}: {
  review: ReviewStatus;
  testId: string;
  size?: string;
}) {
  const look = REVIEW_SEAL[review.kind];
  return (
    <Tooltip title={<ReviewCard review={review} />} placement="top" variant="outlined" enterDelay={200}>
      <Box
        component="button"
        type="button"
        data-testid={testId}
        data-review-state={review.kind}
        data-review-stale={('stale' in review && review.stale) || undefined}
        aria-label={`${reviewStatusLabel(review)}, PR #${review.pr.number}. Opens on GitHub.`}
        onPointerDown={stop}
        onKeyDown={stop}
        onClick={event => openReview(event, review)}
        sx={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          flex: '0 0 auto',
          boxSizing: 'border-box',
          width: size,
          height: size,
          p: 0,
          m: 0,
          borderRadius: '50%',
          border: '1.5px solid',
          borderColor: look.color,
          bgcolor: look.hollow ? 'transparent' : look.color,
          color: look.hollow ? look.color : '#1f1208',
          fontFamily: 'inherit',
          fontSize: `calc(${size} * 0.7)`,
          fontWeight: 700,
          lineHeight: 1,
          textShadow: 'none',
          cursor: 'pointer',
          pointerEvents: 'auto',
          // A stale verdict is drawn faded: it is about a commit the PR has moved past.
          opacity: 'stale' in review && review.stale ? 0.6 : 1,
          '&:focus-visible': { outline: '2px solid', outlineColor: 'focusVisible', outlineOffset: 1 },
        }}
      >
        <span aria-hidden>{look.glyph}</span>
      </Box>
    </Tooltip>
  );
}
