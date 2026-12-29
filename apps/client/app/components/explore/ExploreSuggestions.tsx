import React, { useId, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { Box, Button, IconButton, Sheet, Tooltip, Typography } from '@mui/joy';
import CloseIcon from '@mui/icons-material/Close';
import LockOutlinedIcon from '@mui/icons-material/LockOutlined';
import type { ExploreSuggestion } from '@bike4mind/common';
import { useDismissSuggestion } from '@client/app/hooks/data/exploreSuggestions';
import { visuallyHidden } from '@client/app/utils/a11yStyles';
import { ExploreThumbnail } from './ExploreCard';
import { ROW_QUERY } from './exploreLayout';
import { useSuggestionShown } from './useSuggestionShown';

// Brings the publish dialog and the artifact viewers, which Explore needs for nothing else.
const ExploreReview = dynamic(() => import('./ExploreReview'), { ssr: false });

const editedText = (count: number) => (count === 1 ? 'Edited once' : `Edited ${count.toLocaleString()} times`);

type SuggestionCardProps = {
  suggestion: ExploreSuggestion;
  onReview: (opener: HTMLElement) => void;
  onDismiss: () => void;
};

function SuggestionCard({ suggestion, onReview, onDismiss }: SuggestionCardProps) {
  const { artifactId, title, editCount } = suggestion;
  const titleId = useId();
  const buttonId = useId();
  return (
    <Sheet
      component="li"
      variant="outlined"
      data-testid="explore-suggestion"
      sx={{
        position: 'relative',
        display: 'flex',
        alignItems: 'center',
        gap: 1.75,
        minWidth: 0,
        p: 1.5,
        borderRadius: '0.875rem',
      }}
    >
      <Box
        aria-hidden
        sx={{
          position: 'relative',
          flex: 'none',
          width: '6.5rem',
          aspectRatio: '16 / 10',
          borderRadius: '0.5rem',
          overflow: 'hidden',
        }}
      >
        <ExploreThumbnail item={{ publicId: artifactId, title }} />
      </Box>
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography
          id={titleId}
          level="title-sm"
          component="h3"
          textColor="text.primary"
          sx={{
            display: '-webkit-box',
            WebkitLineClamp: 2,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
            overflowWrap: 'anywhere',
            mr: 3.5,
          }}
        >
          {title}
        </Typography>
        <Typography level="body-xs" textColor="text.secondary" sx={{ mt: 0.25 }}>
          {editedText(editCount)}
        </Typography>
        <Button
          id={buttonId}
          variant="plain"
          size="sm"
          onClick={event => onReview(event.currentTarget)}
          aria-labelledby={`${buttonId} ${titleId}`}
          data-testid={`explore-suggestion-review-${artifactId}`}
          sx={{ mt: 0.25, ml: -1, px: 1 }}
        >
          Review and publish
        </Button>
      </Box>
      <Tooltip title="Stop suggesting this">
        <IconButton
          variant="plain"
          color="neutral"
          onClick={onDismiss}
          aria-label={`Stop suggesting ${title}`}
          data-testid={`explore-suggestion-dismiss-${artifactId}`}
          sx={{ position: 'absolute', top: '0.25rem', right: '0.25rem', width: '2.25rem', height: '2.25rem' }}
        >
          <CloseIcon sx={{ fontSize: '1.25rem' }} />
        </IconButton>
      </Tooltip>
    </Sheet>
  );
}

type ExploreSuggestionsProps = {
  suggestions: ExploreSuggestion[];
  /** Takes focus when the last suggestion goes away. */
  pageHeadingRef: React.RefObject<HTMLHeadingElement | null>;
};

/** Private artifacts their owner worked on and may want to publish. Only the owner sees this row. */
export function ExploreSuggestions({ suggestions, pageHeadingRef }: ExploreSuggestionsProps) {
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const [reviewing, setReviewing] = useState<ExploreSuggestion | null>(null);
  const dismiss = useDismissSuggestion();
  const isShown = suggestions.length > 0;
  useSuggestionShown('explore', isShown);

  const focusAfter = (removedId: string | null) => {
    const left = suggestions.filter(({ artifactId }) => artifactId !== removedId);
    (left.length > 0 ? headingRef : pageHeadingRef).current?.focus();
  };
  const closeReview = () => {
    setReviewing(null);
    // Publishing takes the card away, so look once that has been drawn.
    requestAnimationFrame(() => {
      const next = [openerRef.current, headingRef.current, pageHeadingRef.current].find(
        element => element?.isConnected
      );
      next?.focus();
    });
  };

  return (
    <>
      {isShown && (
        <Box
          component="section"
          aria-labelledby={headingId}
          data-testid="explore-suggestions"
          sx={{
            flexShrink: 0,
            minWidth: 0,
            p: 2,
            border: '1px dashed',
            borderColor: 'neutral.outlinedBorder',
            borderRadius: '1.25rem',
            [ROW_QUERY]: { p: 2.5 },
          }}
        >
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, mb: 0.5 }}>
            <Typography
              id={headingId}
              ref={headingRef}
              tabIndex={-1}
              level="title-lg"
              component="h2"
              fontWeight="xl"
              sx={{ minWidth: 0, outline: 'none' }}
            >
              Ready to share?
            </Typography>
            <Typography
              level="body-xs"
              textColor="text.secondary"
              startDecorator={<LockOutlinedIcon sx={{ fontSize: '0.9375rem' }} />}
              sx={{ ml: 'auto', flex: 'none' }}
            >
              <Box component="span" sx={{ ...visuallyHidden, [ROW_QUERY]: { all: 'unset' } }}>
                Only you can see this
              </Box>
            </Typography>
          </Box>
          <Typography level="body-sm" textColor="text.secondary" sx={{ mb: 2 }}>
            Artifacts you&apos;ve worked on that aren&apos;t published yet.
          </Typography>
          <Box
            component="ul"
            sx={{
              listStyle: 'none',
              m: 0,
              p: 0,
              display: 'grid',
              gap: 1.5,
              gridTemplateColumns: 'minmax(0, 1fr)',
              [ROW_QUERY]: { gap: 2, gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' },
            }}
          >
            {suggestions.map(suggestion => (
              <SuggestionCard
                key={suggestion.artifactId}
                suggestion={suggestion}
                onReview={opener => {
                  openerRef.current = opener;
                  setReviewing(suggestion);
                }}
                onDismiss={() => {
                  focusAfter(suggestion.artifactId);
                  dismiss(suggestion.artifactId);
                }}
              />
            ))}
          </Box>
        </Box>
      )}
      {reviewing && (
        <ExploreReview
          artifactId={reviewing.artifactId}
          title={reviewing.title}
          surface="explore"
          onClose={closeReview}
        />
      )}
    </>
  );
}
