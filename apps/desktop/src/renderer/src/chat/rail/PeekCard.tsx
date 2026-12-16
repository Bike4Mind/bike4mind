import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Box from '@mui/joy/Box';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { ChatArtifactSummary } from '@shared/chat';
import { sourceLine } from '../artifactLibrary';
import { EyeIcon } from '../icons';
import { ArtifactPreview, useCardPreview } from './ArtifactPreview';
import { AccessStatus, LiveBadge } from './artifactLive';
import { shortLiveUrl } from './artifactFormat';
import { Sparkline } from './Sparkline';
import type { CardBody } from './useArtifactsFeed';

export const PEEK_DELAY_MS = 250;
export const PEEK_WIDTH = 440;
const PEEK_PREVIEW_HEIGHT = Math.round((PEEK_WIDTH * 10) / 16);
/** Preview plus the text block under it; used to keep the card inside the viewport before it is measured. */
const PEEK_HEIGHT_ESTIMATE = PEEK_PREVIEW_HEIGHT + 104;
const GAP = 14;
const MARGIN = 8;
const ZOOM_EASE = 'cubic-bezier(.16,1,.3,1)';

/** The place asks for the peeked body itself, ahead of the thumbnail queue. */
const ignoreNear = () => {};

export type PeekState = { id: string; anchor: HTMLElement; pinned: boolean } | null;

export function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Where the card goes beside its thumbnail: to the right, flipped to the left when it would leave
 * the viewport, and shifted up as needed. `origin` is the thumbnail centre in the card's own
 * coordinates, so the zoom starts from the thumbnail.
 */
export function placePeek(
  anchor: Pick<DOMRect, 'left' | 'right' | 'top' | 'width' | 'height'>,
  viewport: { width: number; height: number },
  size: { width: number; height: number } = { width: PEEK_WIDTH, height: PEEK_HEIGHT_ESTIMATE }
): { left: number; top: number; originX: number; originY: number; side: 'right' | 'left' } {
  const fitsRight = anchor.right + GAP + size.width <= viewport.width - MARGIN;
  const side = fitsRight ? 'right' : 'left';
  const rawLeft = fitsRight ? anchor.right + GAP : anchor.left - GAP - size.width;
  const left = Math.max(MARGIN, Math.min(rawLeft, viewport.width - size.width - MARGIN));
  const rawTop = anchor.top + anchor.height / 2 - 60;
  const top = Math.max(MARGIN, Math.min(rawTop, viewport.height - size.height - MARGIN));
  return {
    left,
    top,
    side,
    originX: anchor.left + anchor.width / 2 - left,
    originY: anchor.top + anchor.height / 2 - top,
  };
}

/**
 * The one peek the list can have open: a hover held for PEEK_DELAY_MS opens it, leaving closes it
 * unless it was pinned with Space, and a pinned card follows the focus as the arrows move it.
 * Every callback is stable so memoized rows do not re-render on a hover elsewhere.
 */
export function usePeek() {
  const [peek, setPeek] = useState<PeekState>(null);
  const peekRef = useRef<PeekState>(null);
  peekRef.current = peek;
  const timer = useRef<number | null>(null);

  const cancel = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  }, []);
  const close = useCallback(() => {
    cancel();
    setPeek(null);
  }, [cancel]);

  const hoverStart = useCallback(
    (id: string, anchor: HTMLElement) => {
      cancel();
      if (peekRef.current?.pinned) return;
      timer.current = window.setTimeout(() => {
        timer.current = null;
        setPeek({ id, anchor, pinned: false });
      }, PEEK_DELAY_MS);
    },
    [cancel]
  );
  const hoverEnd = useCallback(() => {
    cancel();
    setPeek(current => (current && !current.pinned ? null : current));
  }, [cancel]);
  /** Space on a focused row: opens and pins its card, or closes the one already pinned. */
  const togglePin = useCallback(
    (id: string, anchor: HTMLElement) => {
      cancel();
      setPeek(current => (current?.pinned && current.id === id ? null : { id, anchor, pinned: true }));
    },
    [cancel]
  );
  /** Focus moved to another row: a pinned card moves with it. */
  const follow = useCallback((id: string, anchor: HTMLElement) => {
    setPeek(current => (current?.pinned && current.id !== id ? { id, anchor, pinned: true } : current));
  }, []);

  useEffect(() => cancel, [cancel]);

  useEffect(() => {
    if (!peek) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      setPeek(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [peek]);

  const handlers = useMemo(
    () => ({ hoverStart, hoverEnd, togglePin, follow, close }),
    [hoverStart, hoverEnd, togglePin, follow, close]
  );
  return { peek, handlers };
}

export type PeekHandlers = ReturnType<typeof usePeek>['handlers'];

/**
 * The large preview beside a hovered thumbnail. `aria-hidden` and never focusable: the row already
 * carries the same text, so a screen reader hears nothing twice. It zooms from the thumbnail's own
 * centre (320ms); under reduced motion it only fades.
 * A long page scrolls slowly inside the card, except under reduced motion.
 */
export function PeekCard({
  summary,
  anchor,
  body,
  mode,
}: {
  summary: ChatArtifactSummary;
  anchor: HTMLElement;
  body: CardBody | undefined;
  mode: 'light' | 'dark';
}) {
  const [shown, setShown] = useState(false);
  const reduced = prefersReducedMotion();
  const live = summary.live ?? null;
  const image = useCardPreview(summary, true, ignoreNear);
  const place = placePeek(anchor.getBoundingClientRect(), { width: window.innerWidth, height: window.innerHeight });

  useEffect(() => {
    // One frame at the start state first, or the browser would never see the transition begin.
    const frame = window.requestAnimationFrame(() => setShown(true));
    return () => window.cancelAnimationFrame(frame);
  }, []);

  return createPortal(
    <Box
      aria-hidden="true"
      data-testid="artifacts-place-peek"
      data-artifact-id={summary.id}
      data-motion={reduced ? 'fade' : 'zoom'}
      data-side={place.side}
      data-open={shown ? 'true' : 'false'}
      sx={{
        position: 'fixed',
        left: place.left,
        top: place.top,
        width: PEEK_WIDTH,
        zIndex: 1400,
        pointerEvents: 'none',
        borderRadius: 'lg',
        overflow: 'hidden',
        bgcolor: 'background.surface',
        border: '1px solid',
        borderColor: 'neutral.outlinedBorder',
        boxShadow: 'xl',
        opacity: shown ? 1 : 0,
        transformOrigin: `${place.originX}px ${place.originY}px`,
        transform: reduced ? 'none' : shown ? 'scale(1)' : 'scale(0.14)',
        transition: reduced ? 'opacity 150ms' : `transform 320ms ${ZOOM_EASE}, opacity 180ms`,
      }}
    >
      <Box
        sx={{
          position: 'relative',
          height: PEEK_PREVIEW_HEIGHT,
          bgcolor: 'background.level1',
          borderBottom: '1px solid',
          borderColor: 'divider',
        }}
      >
        <ArtifactPreview
          summary={summary}
          body={body}
          image={image}
          near
          mode={mode}
          avatarSize={56}
          autoScroll={!reduced}
        />
        <Box sx={{ position: 'absolute', top: 10, left: 10 }}>
          <LiveBadge live={live !== null} testId="artifacts-place-peek-badge" />
        </Box>
      </Box>
      <Box sx={{ px: 1.75, py: 1.5 }}>
        <Typography level="title-md" noWrap data-testid="artifacts-place-peek-title">
          {summary.title}
        </Typography>
        <Typography
          level="body-xs"
          textColor="text.tertiary"
          noWrap
          sx={{ fontFamily: live ? 'code' : undefined, mt: 0.25 }}
          data-testid="artifacts-place-peek-url"
        >
          {live ? shortLiveUrl(live.url) : sourceLine(summary.source)}
        </Typography>
        <Stack direction="row" alignItems="center" spacing={1.75} sx={{ mt: 1.25 }}>
          <AccessStatus live={live} testId="artifacts-place-peek-status" />
          {live && (
            <>
              <Stack direction="row" alignItems="center" spacing={0.5} sx={{ color: 'text.secondary' }}>
                <EyeIcon />
                <Typography level="body-sm" textColor="text.secondary">
                  {live.viewCount.toLocaleString()}
                </Typography>
              </Stack>
              <Sparkline values={live.viewsLast7Days} />
            </>
          )}
          <Typography level="body-xs" textColor="text.tertiary" sx={{ ml: 'auto !important' }}>
            <Box
              component="kbd"
              sx={{
                fontFamily: 'inherit',
                px: 0.5,
                mr: 0.5,
                borderRadius: 'xs',
                border: '1px solid',
                borderColor: 'divider',
              }}
            >
              Space
            </Box>
            to pin
          </Typography>
        </Stack>
      </Box>
    </Box>,
    document.body
  );
}
