import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { Box } from '@mui/joy';
import { scaledPx } from '@client/app/utils/pxToRem';
import { studioColor, studioRadius } from '../design/studioTokens';

const POPOVER_WIDTH = 320;

const clipIn = (container: HTMLElement | null, clipId: string) =>
  container?.querySelector<HTMLElement>(`[data-clip-id="${clipId}"]`) ?? null;

/**
 * The clip inspector, anchored under the selected clip inside `container` (which must be positioned). Escape or a
 * press outside closes it and returns focus to the clip; a press on another clip, or inside a select's open list,
 * does not.
 */
const InspectorPopover = ({
  container,
  clipId,
  layoutKey,
  onClose,
  children,
}: {
  container: HTMLElement | null;
  clipId: string;
  /** Changes whenever the clip may have moved, so the popover follows it. */
  layoutKey: unknown;
  onClose: () => void;
  children: ReactNode;
}) => {
  const ref = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });
  // Written straight to the element: a measured position is layout, not render state.
  useLayoutEffect(() => {
    const clip = clipIn(container, clipId);
    const popover = ref.current;
    if (!container || !clip || !popover) return;
    const box = container.getBoundingClientRect();
    const anchor = clip.getBoundingClientRect();
    const width = Math.min(scaledPx(POPOVER_WIDTH), box.width);
    popover.style.left = `${Math.max(0, Math.min(anchor.left - box.left, box.width - width))}px`;
    popover.style.top = `${anchor.bottom - box.top + 6}px`;
  }, [container, clipId, layoutKey]);

  useEffect(() => {
    const ignored = (target: EventTarget | null) =>
      target instanceof Element &&
      (ref.current?.contains(target) === true ||
        target.closest('[data-clip-id], [role="listbox"], [role="tooltip"]') !== null);
    const onPointerDown = (event: Event) => {
      if (!ignored(event.target)) onCloseRef.current();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Escape in the title or a dialog elsewhere on the page is not meant for the inspector.
      const { target } = event;
      if (
        target instanceof Element &&
        target !== document.body &&
        !ref.current?.contains(target) &&
        !container?.contains(target)
      )
        return;
      if (event.target instanceof Element && event.target.closest('[role="listbox"], [aria-expanded="true"]')) return;
      onCloseRef.current();
      clipIn(container, clipId)?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [container, clipId]);

  return (
    <Box
      ref={ref}
      role="dialog"
      aria-label="Clip inspector"
      tabIndex={-1}
      data-testid="production-inspector-popover"
      sx={{
        position: 'absolute',
        width: POPOVER_WIDTH,
        maxWidth: '100%',
        maxHeight: 'min(70vh, 560px)',
        overflowY: 'auto',
        zIndex: 10,
        bgcolor: studioColor('surface'),
        border: `1px solid ${studioColor('border')}`,
        borderRadius: studioRadius('lg'),
        boxShadow: '0 12px 32px rgba(0, 0, 0, 0.25)',
        outline: 'none',
        '&:focus-visible': { outline: `2px solid ${studioColor('focus-ring')}` },
      }}
    >
      {children}
    </Box>
  );
};

export default InspectorPopover;
