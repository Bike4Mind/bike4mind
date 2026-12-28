import React from 'react';
import { Box, Button, Sheet, Typography } from '@mui/joy';
import EmojiEventsOutlinedIcon from '@mui/icons-material/EmojiEventsOutlined';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import VisibilityOutlinedIcon from '@mui/icons-material/VisibilityOutlined';
import type { ExploreItem, ExplorePeriod } from '@bike4mind/common';
import { Sparkline } from '@client/app/components/artifacts/library/Sparkline';
import {
  ExplorePublisherAvatar,
  ExploreThumbnail,
  NEW_TAB_LINK,
  pageOpenHandlers,
  quickLookLinkHandlers,
  type OpenQuickLook,
} from './ExploreCard';
import { ReactionPills } from './ReactionBar';
import { formatCompactCount, periodLabel, publisherName } from './exploreFormat';
import type { TrackPageOpened } from './useExploreTracking';
import { SPOTLIGHT_SIDE_BY_SIDE_QUERY as SIDE_BY_SIDE_QUERY } from './exploreLayout';

const SPOTLIGHT_TAGS = 3;

/** Trending's #1, given the width of the grid above the rest. */
export function ExploreSpotlight({
  item,
  period,
  onOpen,
  onPageOpened,
}: {
  item: ExploreItem;
  period: ExplorePeriod;
  onOpen?: OpenQuickLook;
  onPageOpened?: TrackPageOpened;
}) {
  const trackOpened = () => onPageOpened?.(item, 'spotlight');
  const tags = item.tags.slice(0, SPOTLIGHT_TAGS);
  return (
    <Sheet
      variant="outlined"
      data-testid="explore-spotlight"
      sx={{
        display: 'grid',
        gridTemplateColumns: '1fr',
        borderRadius: '1rem',
        [SIDE_BY_SIDE_QUERY]: { gridTemplateColumns: '1.25fr 1fr' },
        overflow: 'hidden',
        bgcolor: 'background.surface',
      }}
    >
      <Box
        component="a"
        href={item.url}
        {...NEW_TAB_LINK}
        {...quickLookLinkHandlers(onOpen, trackOpened)}
        aria-label={item.title}
        data-explore-id={item.publicId}
        data-testid="explore-spotlight-preview-link"
        sx={theme => ({
          position: 'relative',
          display: 'block',
          minHeight: '11rem',
          '&:focus-visible': { outline: `2px solid ${theme.vars.palette.primary[500]}`, outlineOffset: '-2px' },
          // Full shorthands with the token: a bare '1px solid' in a later rule would reset the color.
          borderBottom: `1px solid ${theme.vars.palette.divider}`,
          [SIDE_BY_SIDE_QUERY]: {
            minHeight: '16rem',
            borderBottom: 'none',
            borderRight: `1px solid ${theme.vars.palette.divider}`,
          },
        })}
      >
        <ExploreThumbnail item={item} size="spotlight" />
      </Box>
      <Box
        sx={{ p: 2, [SIDE_BY_SIDE_QUERY]: { p: 3 }, display: 'flex', flexDirection: 'column', gap: 1.25, minWidth: 0 }}
      >
        <Typography
          level="body-xs"
          textColor="warning.plainColor"
          startDecorator={<EmojiEventsOutlinedIcon sx={{ fontSize: '1rem' }} />}
          sx={{ textTransform: 'uppercase', fontWeight: 'xl', letterSpacing: '0.06em' }}
          data-testid="explore-spotlight-eyebrow"
        >
          #1 {periodLabel(period)}
        </Typography>
        <Typography level="h3" fontWeight="xl" sx={{ wordBreak: 'break-word' }}>
          {item.title}
        </Typography>
        {item.description && (
          <Typography
            level="body-md"
            textColor="text.secondary"
            sx={{ display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}
          >
            {item.description}
          </Typography>
        )}
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
          <ExplorePublisherAvatar publisher={item.publisher} size="1.75rem" />
          <Typography level="body-sm" textColor="text.secondary" noWrap>
            <Typography component="span" textColor="text.primary" fontWeight="md">
              {publisherName(item.publisher)}
            </Typography>
            {tags.length > 0 && ` \u00b7 ${tags.join(', ')}`}
          </Typography>
        </Box>
        <Box
          sx={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            columnGap: 1.5,
            rowGap: 0.75,
            whiteSpace: 'nowrap',
          }}
        >
          <Typography
            level="body-sm"
            textColor="text.secondary"
            startDecorator={<VisibilityOutlinedIcon sx={{ fontSize: '1rem' }} />}
          >
            {formatCompactCount(item.viewCount)}
          </Typography>
          <Typography level="body-sm" textColor="success.plainColor" fontWeight="lg">
            +{formatCompactCount(item.periodViews)} {periodLabel(period)}
          </Typography>
          <Box sx={{ width: '4rem', height: '1.125rem', '& svg': { width: '100%', height: '100%' } }}>
            <Sparkline values={item.dailyViews} width={64} height={18} />
          </Box>
          <ReactionPills item={item} limit={2} />
        </Box>
        <Box sx={{ mt: 'auto', pt: 1 }}>
          <Button
            component="a"
            href={item.url}
            {...NEW_TAB_LINK}
            {...pageOpenHandlers(trackOpened)}
            endDecorator={<OpenInNewIcon />}
            data-testid="explore-spotlight-open-btn"
            aria-label={`Open ${item.title}`}
          >
            Open page
          </Button>
        </Box>
      </Box>
    </Sheet>
  );
}

export default ExploreSpotlight;
