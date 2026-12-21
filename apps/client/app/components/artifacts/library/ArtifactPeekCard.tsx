import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Box, Typography } from '@mui/joy';
import VisibilityOutlinedIcon from '@mui/icons-material/VisibilityOutlined';
import type { ArtifactListItem } from '@bike4mind/common';
import { ArtifactStatusBadge, PreviewBadge } from './ArtifactStatusBadge';
import { Sparkline } from './Sparkline';
import { formatRelativeDate, shortLiveUrl } from './artifactLibraryFormat';
import { RowPreview, rowThumbnailUrl } from './artifactRowPreview';
import { realPx, scaledPx } from '@client/app/utils/pxToRem';
import { displayTitle } from './useArtifactActions';

const CARD_WIDTH = 440;
const GAP = 12;
const MARGIN = 8;
const ZOOM_EASE = 'cubic-bezier(.16,1,.3,1)';

type Placement = { left: number; top: number; width: number; originX: number; originY: number };

/** Beside the thumbnail, flipped to its left or shifted up so the card stays inside the viewport. */
export function placePeekCard(anchor: DOMRect, cardHeight: number, viewport: { width: number; height: number }) {
  const width = Math.min(scaledPx(CARD_WIDTH), viewport.width - 2 * MARGIN);
  let left = anchor.right + GAP;
  if (left + width > viewport.width - MARGIN) left = anchor.left - GAP - width;
  if (left < MARGIN) left = Math.max(MARGIN, viewport.width - MARGIN - width);
  const centreY = anchor.top + anchor.height / 2;
  const top = Math.max(MARGIN, Math.min(centreY - cardHeight / 2, viewport.height - MARGIN - cardHeight));
  return {
    left,
    top,
    width,
    originX: anchor.left + anchor.width / 2 - left,
    originY: centreY - top,
  } satisfies Placement;
}

/** A long page's screenshot, scrolled slowly from top to bottom inside the frame once the card opens. */
function ScrollingShot({ src, scrolling }: { src: string; scrolling: boolean }) {
  const frameRef = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(0);
  return (
    <Box ref={frameRef} sx={{ position: 'absolute', inset: 0, overflow: 'hidden', bgcolor: 'background.level1' }}>
      <img
        src={src}
        alt=""
        decoding="async"
        referrerPolicy="no-referrer"
        onLoad={event =>
          setOverflow(Math.max(0, event.currentTarget.offsetHeight - (frameRef.current?.offsetHeight ?? 0)))
        }
        style={{
          display: 'block',
          width: '100%',
          height: 'auto',
          minHeight: '100%',
          objectFit: 'cover',
          objectPosition: 'top',
          transform: scrolling && overflow > 0 ? `translateY(-${overflow}px)` : 'none',
          transition: scrolling ? 'transform 6s linear' : 'none',
        }}
      />
    </Box>
  );
}

export type ArtifactPeekCardProps = {
  item: ArtifactListItem;
  anchor: HTMLElement;
  pinned: boolean;
  reducedMotion: boolean;
};

/**
 * The list's hover peek: a 440px card that zooms out of the thumbnail with the large preview, status,
 * title, URL and views. Decorative (`aria-hidden`, never focusable): the row already says the same.
 */
export function ArtifactPeekCard({ item, anchor, pinned, reducedMotion }: ArtifactPeekCardProps) {
  const cardRef = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<Placement | null>(null);
  const [entered, setEntered] = useState(false);

  useLayoutEffect(() => {
    const place = () =>
      setPlacement(
        placePeekCard(anchor.getBoundingClientRect(), cardRef.current?.offsetHeight ?? 0, {
          width: window.innerWidth,
          height: window.innerHeight,
        })
      );
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [anchor]);

  // A frame at the start state first, so the zoom (or fade) has something to transition from. The
  // caller keys the card by row, so a card that moves to another row zooms in afresh.
  useEffect(() => {
    const frame = requestAnimationFrame(() => setEntered(true));
    return () => cancelAnimationFrame(frame);
  }, []);

  const live = item.live;
  const thumbnailUrl = rowThumbnailUrl(item);
  const motion = reducedMotion ? 'fade' : 'zoom';

  return createPortal(
    <Box
      ref={cardRef}
      aria-hidden
      data-testid="artifact-library-peek"
      data-motion={motion}
      data-pinned={pinned}
      sx={{
        position: 'fixed',
        left: realPx(placement?.left ?? 0),
        top: realPx(placement?.top ?? 0),
        width: placement ? realPx(placement.width) : CARD_WIDTH,
        zIndex: 'popup',
        pointerEvents: 'none',
        visibility: placement ? 'visible' : 'hidden',
        borderRadius: 'lg',
        overflow: 'hidden',
        bgcolor: 'background.surface',
        border: '1px solid',
        borderColor: 'divider',
        boxShadow: 'lg',
        opacity: entered ? 1 : 0,
        transformOrigin: placement ? `${realPx(placement.originX)} ${realPx(placement.originY)}` : 'center',
        ...(reducedMotion
          ? { transform: 'none', transition: 'opacity 150ms' }
          : {
              transform: entered ? 'scale(1)' : 'scale(0.14)',
              transition: `transform 320ms ${ZOOM_EASE}, opacity 180ms`,
            }),
      }}
    >
      <Box
        sx={{
          position: 'relative',
          aspectRatio: '16 / 10',
          borderBottom: '1px solid',
          borderColor: 'divider',
          overflow: 'hidden',
        }}
      >
        {thumbnailUrl ? (
          <ScrollingShot src={thumbnailUrl} scrolling={entered && !reducedMotion} />
        ) : (
          <Box sx={{ position: 'absolute', inset: 0 }}>
            <RowPreview item={item} size="fill" />
          </Box>
        )}
        <Box sx={{ position: 'absolute', top: 10, left: 10 }}>
          <PreviewBadge live={live !== null} />
        </Box>
      </Box>
      <Box sx={{ px: 1.75, py: 1.5, minWidth: 0 }}>
        <Typography level="title-md" noWrap>
          {displayTitle(item.title)}
        </Typography>
        <Typography level="body-xs" textColor="text.tertiary" noWrap sx={{ fontFamily: 'code', mt: 0.25 }}>
          {live ? shortLiveUrl(live.url) : 'Not published'}
        </Typography>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.75, mt: 1.25, minWidth: 0 }}>
          {live ? (
            <>
              <ArtifactStatusBadge live={live} />
              <Typography
                level="body-sm"
                textColor="text.secondary"
                startDecorator={<VisibilityOutlinedIcon sx={{ fontSize: 16 }} />}
              >
                {live.viewCount.toLocaleString()}
              </Typography>
              <Sparkline values={live.viewsLast7Days} />
            </>
          ) : (
            <Typography level="body-sm" textColor="text.tertiary">
              Updated {formatRelativeDate(item.updatedAt)}
            </Typography>
          )}
          <Typography level="body-xs" textColor="text.tertiary" sx={{ ml: 'auto', flex: 'none' }}>
            <Box
              component="kbd"
              sx={{
                fontFamily: 'body',
                fontSize: 'xs',
                px: 0.5,
                mr: 0.5,
                borderRadius: 'xs',
                border: '1px solid',
                borderColor: 'divider',
              }}
            >
              Space
            </Box>
            {pinned ? 'to close' : 'to pin'}
          </Typography>
        </Box>
      </Box>
    </Box>,
    document.body
  );
}

export default ArtifactPeekCard;
