import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { Box, Button, IconButton, Sheet, Stack, Typography } from '@mui/joy';
import { keyframes } from '@mui/system';
import CloseIcon from '@mui/icons-material/Close';
import type { TutorialCardSide } from '@bike4mind/common';
import { a11y, a11yAttr } from './a11y';
import { COACH_ABOVE_SELECTOR, COACH_COVER_ATTR, COACH_COVER_SELECTOR, COACH_TOP_BAR_SELECTOR } from './coachCover';
import { realPx } from '@client/app/utils/pxToRem';
import { CLOSED_MODAL_ROOT, FOCUSABLE, bridgeDialogFocus, topModalDialog } from './dialogFocus';

const CARD_WIDTH = 340;
// Joy's `sm` breakpoint. Below it a card beside its anchor leaves no room for either, so it docks to an edge.
const PHONE_WIDTH = 600;
const PANEL_WIDTH = 960;
const EDGE = 16;
const DOCK = EDGE * 1.5;
const GAP = 12;
const RING_PAD = 6;
// How long after a step starts the card keeps re-revealing an anchor the page moves out of view (a reply
// laid out late, a list re-measuring), and how still the layout must be before it looks again.
const SETTLE_MS = 2000;
const QUIET_MS = 150;
// Any of these means the user took over the page, so the card stops pulling the anchor back.
const USER_INPUT = ['wheel', 'touchmove', 'keydown', 'pointerdown'] as const;
const SETTLED = ['transitionend', 'animationend'] as const;
// Above the host's side drawer and any modal, since an anchor such as a nav item or a solver panel's race
// button sits in one and the card has to stay pressable over its backdrop.
const LAYER = 'calc(var(--joy-zIndex-modal, 1300) + 1)';
/** One layer above the card, for anything that has to open over it. */
export const ABOVE_COACH_CARD = 'calc(var(--joy-zIndex-modal, 1300) + 2)';
const PULSE = (alpha: number) => `rgba(var(--joy-palette-primary-mainChannel) / ${alpha})`;
// A ripple out from the ring, so the step's target is findable at a glance (a file button, a sidebar entry).
const ringPulse = keyframes`
  0% { box-shadow: 0 0 0 0 ${PULSE(0.55)}; }
  70% { box-shadow: 0 0 0 10px ${PULSE(0)}; }
  100% { box-shadow: 0 0 0 0 ${PULSE(0)}; }
`;

/** Toasts the host raises. One lands over the composer's controls just as a step points at Send. */
export const TOAST_SELECTOR = '[data-sonner-toast]';

/**
 * What the step pill keeps clear of on every step, beside what the step avoids: the composer's voice button
 * sits in the corner the pill docks in, and a step pointing at the canvas has no reason to name it.
 */
export const PILL_AVOID_SELECTOR = `${TOAST_SELECTOR}, [data-testid="voice-record-btn"]`;

/**
 * The newest assistant answer. A step that follows a reply is nearly always about it, so an anchored card keeps
 * clear of it on every step, as it does of toasts. Tour steps that `avoid` the answer select the same last item.
 */
export const LATEST_ANSWER_SELECTOR =
  '[data-testid="virtuoso-item-list"] > :last-child [data-testid="ai-response-root-container"]';

/** The account-menu button at the foot of the nav drawer, matched only while the drawer is open over the page. */
export const DRAWER_ACCOUNT_SELECTOR = `${COACH_COVER_SELECTOR} [data-testid="profile-menu-card"]`;

/**
 * The stack of account notes over the composer (SessionBottom), such as the low-balance offer with its Get Pro,
 * Top up and Switch buttons. A card pointing at Send would sit on them, so an anchored card keeps clear of it on
 * every step. The stack is empty, and so measures nothing, while no note shows.
 */
export const COMPOSER_NOTE_SELECTOR = '[data-testid="session-composer-notes"]';

export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const toRect = ({ left, top, right, bottom }: Rect): Rect => ({ left, top, right, bottom });
const sameRect = (a: Rect | null, b: Rect | null) =>
  a === b || (!!a && !!b && a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom);
const sameRects = (a: readonly Rect[], b: readonly Rect[]) =>
  a.length === b.length && a.every((rect, i) => sameRect(rect, b[i]));

const HIDDEN_ATTR = a11yAttr('ariaHidden');
const COVERED_SELECTOR = `[${HIDDEN_ATTR}="true"], [inert]`;

const findAnchor = (anchor: string, scope?: string) =>
  document.querySelector<HTMLElement>(`${scope ? `${scope} ` : ''}[data-testid="${CSS.escape(anchor)}"]`);

/** Whether any of the element falls outside the window or outside a scrolling box it sits in, such as the chat. */
function outOfView(element: HTMLElement): boolean {
  const { top, bottom } = element.getBoundingClientRect();
  if (top < 0 || bottom > window.innerHeight) return true;
  for (let box = element.parentElement; box; box = box.parentElement) {
    if (!/(auto|scroll|overlay)/.test(getComputedStyle(box).overflowY)) continue;
    const clip = box.getBoundingClientRect();
    if (top < clip.top || bottom > clip.bottom) return true;
  }
  return false;
}

/** The anchor element, its viewport rect, and the rect of its scope (the canvas node it sits in, say). */
function useAnchorRect(anchor: string | undefined, scope: string | undefined, stepKey: string) {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [rect, setRect] = useState<Rect | null>(null);
  const [scopeRect, setScopeRect] = useState<Rect | null>(null);

  useEffect(() => {
    if (!anchor) {
      setElement(null);
      return;
    }
    const isCurrent = (el: HTMLElement | null) =>
      !!el?.isConnected && el.getAttribute('data-testid') === anchor && (!scope || !!el.closest(scope));
    const sync = () => setElement(current => (isCurrent(current) ? current : findAnchor(anchor, scope)));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [anchor, scope]);

  useEffect(() => {
    if (!element) {
      setRect(null);
      setScopeRect(null);
      return;
    }
    const container = scope ? element.closest<HTMLElement>(scope) : null;
    const measure = () => {
      // The ring draws above every modal, so an anchor a modal has covered (and hidden from assistive tech)
      // would get a ring floating over the modal's own content.
      const covered = !!element.closest(COVERED_SELECTOR);
      const next = covered ? null : toRect(element.getBoundingClientRect());
      const nextScope = container && !covered ? toRect(container.getBoundingClientRect()) : null;
      setRect(current => (sameRect(current, next) ? current : next));
      setScopeRect(current => (sameRect(current, nextScope) ? current : nextScope));
    };
    const reveal = () => {
      if (outOfView(element) && !element.closest(COVERED_SELECTOR))
        element.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
    };
    // The page can still be laying out when the anchor first appears, so look again once it goes quiet. Each
    // scroll, including the card's own, restarts the wait, so a reveal never interrupts one in flight.
    const settleUntil = Date.now() + SETTLE_MS;
    let settling = true;
    let quiet = 0;
    const stopSettling = () => {
      settling = false;
      clearTimeout(quiet);
    };
    const settle = () => {
      if (!settling) return;
      // Past the window, arm nothing new but let a reveal already waiting run.
      if (Date.now() > settleUntil) {
        settling = false;
        return;
      }
      clearTimeout(quiet);
      quiet = window.setTimeout(reveal, QUIET_MS);
    };
    const onLayout = () => {
      measure();
      settle();
    };
    reveal();
    measure();
    for (const type of USER_INPUT) window.addEventListener(type, stopSettling, { capture: true, passive: true });
    const resize = new ResizeObserver(onLayout);
    resize.observe(element);
    if (container) resize.observe(container);
    window.addEventListener('resize', onLayout);
    window.addEventListener('scroll', onLayout, true);
    // A drawer or menu that slides in by CSS fires none of the above when it lands, as the phone attach menu does.
    for (const type of SETTLED) window.addEventListener(type, onLayout, true);
    // A layout shift elsewhere moves the anchor without resizing it, and a modal opening covers it.
    let pending = 0;
    const schedule = () => {
      if (!pending)
        pending = requestAnimationFrame(() => {
          pending = 0;
          onLayout();
        });
    };
    const mutations = new MutationObserver(schedule);
    mutations.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: [HIDDEN_ATTR, 'inert', 'style', 'class', 'hidden'],
    });
    // A canvas pans and zooms by CSS transform, which fires no resize or scroll, so follow the anchor per frame.
    let frame = 0;
    if (element.closest('.react-flow')) {
      const follow = () => {
        measure();
        frame = requestAnimationFrame(follow);
      };
      frame = requestAnimationFrame(follow);
    }
    return () => {
      stopSettling();
      for (const type of USER_INPUT) window.removeEventListener(type, stopSettling, { capture: true });
      cancelAnimationFrame(frame);
      cancelAnimationFrame(pending);
      mutations.disconnect();
      resize.disconnect();
      window.removeEventListener('resize', onLayout);
      window.removeEventListener('scroll', onLayout, true);
      for (const type of SETTLED) window.removeEventListener(type, onLayout, true);
    };
  }, [element, scope, stepKey]);

  return { element, rect, scopeRect };
}

/**
 * The rects of what `selector` matches, kept current as those elements come, go, move and resize. With `within`,
 * only the matches inside it count.
 */
function useRects(selector: string | undefined, within?: HTMLElement | null) {
  const [rects, setRects] = useState<readonly Rect[]>([]);
  useEffect(() => {
    if (!selector) {
      setRects([]);
      return;
    }
    let frame = 0;
    const resize = new ResizeObserver(() => measure());
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const elements = Array.from(document.querySelectorAll<HTMLElement>(selector)).filter(
          el => !within || within.contains(el)
        );
        elements.forEach(el => resize.observe(el));
        const next = elements
          .map(el => toRect(el.getBoundingClientRect()))
          .filter(rect => rect.right > rect.left && rect.bottom > rect.top);
        setRects(current => (sameRects(current, next) ? current : next));
      });
    };
    measure();
    const observer = new MutationObserver(measure);
    // A nav drawer opening or closing only flips its cover attribute, which can bring a match in or out.
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [COACH_COVER_ATTR],
    });
    // A toast slides in and out, so its resting place is known only once its transition ends.
    document.addEventListener('transitionend', measure, true);
    window.addEventListener('resize', measure);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      resize.disconnect();
      document.removeEventListener('transitionend', measure, true);
      window.removeEventListener('resize', measure);
    };
  }, [selector, within]);
  return rects;
}

/** The child of the body that holds `node`. A Joy Modal portals its root there and hides every other one. */
function bodyChildOf(node: HTMLElement | null): HTMLElement | null {
  for (let current = node; current; current = current.parentElement) {
    if (current.parentElement === document.body) return current;
  }
  return null;
}

// Overlays meant to cover the card. Under one the card stays home, so it is covered or hidden as before.
const COVERS_CARD = [COACH_COVER_SELECTOR, COACH_ABOVE_SELECTOR];
const coversCard = (root: Element) =>
  COVERS_CARD.some(selector => root.matches(selector) || root.querySelector(selector) !== null);

/** The root of the topmost open modal dialog the card can move into: not closed, hidden, or covering the card. */
function modalRootForCard(): HTMLElement | null {
  // Must stay in sync with dialogFocus.topModalDialog's dialog query.
  const roots = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]'))
    .filter(dialog => !dialog.closest('[aria-hidden="true"], [data-testid="tutorial-coach-card"]'))
    .map(bodyChildOf)
    .filter((root): root is HTMLElement => !!root && !root.matches(CLOSED_MODAL_ROOT) && !coversCard(root));
  return roots[roots.length - 1] ?? null;
}

/**
 * `covered`: an overlay marked with `coachCover` is open over the page, and the anchor is not inside it.
 * `holder`: the open `coachCover` overlay the anchor is inside, if any.
 * `modalRoot`: see modalRootForCard.
 */
function useOverlays(element: HTMLElement | null) {
  const [covered, setCovered] = useState(false);
  const [holder, setHolder] = useState<HTMLElement | null>(null);
  const [modalRoot, setModalRoot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    const sync = () => {
      const covers = Array.from(document.querySelectorAll<HTMLElement>(COACH_COVER_SELECTOR));
      const around = covers.find(cover => !!element && cover.contains(element)) ?? null;
      setCovered(covers.length > 0 && !around);
      setHolder(around);
      setModalRoot(modalRootForCard());
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      // aria-hidden: a modal stacked over another, or one kept mounted while closed, changes which one is on top.
      attributeFilter: [COACH_COVER_ATTR, 'aria-hidden'],
    });
    return () => observer.disconnect();
  }, [element]);
  return { covered, holder, modalRoot };
}

// What the card keeps off in an open dialog it does not point into: first its footer of action buttons, then
// any control the step may be asking for (a list row's checkbox, a search box). Deliberately not dialogFocus's
// FOCUSABLE, which answers a tab-order question: a disabled Add button still takes up space the card must miss.
const DIALOG_ACTIONS_SELECTOR = '.MuiDialogActions-root';
const DIALOG_CONTROLS_SELECTOR =
  'button, input:not([type="hidden"]), textarea, select, a[href], [role="checkbox"], [role="button"]';
const NO_DIALOG: { actions: readonly Rect[]; controls: readonly Rect[] } = { actions: [], controls: [] };

const intersect = (a: Rect, b: Rect): Rect => ({
  left: Math.max(a.left, b.left),
  top: Math.max(a.top, b.top),
  right: Math.min(a.right, b.right),
  bottom: Math.min(a.bottom, b.bottom),
});
const hasArea = (rect: Rect) => rect.right > rect.left && rect.bottom > rect.top;

/**
 * The part of `element` its scrolling boxes inside `dialog` show, so a row scrolled out of a list is no obstacle.
 * `clips` caches each ancestor's clip (null when it clips nothing) for one measure, since rows share ancestors.
 * `outOfView` and `scrollParent` walk ancestors for related questions and take deliberately different overflow
 * values: `outOfView` leaves out `hidden`, since a clipped anchor is still where the page put it, and
 * `scrollParent` wants a box that actually scrolls.
 */
function shownRect(element: HTMLElement, dialog: HTMLElement, clips: Map<HTMLElement, Rect | null>): Rect {
  let shown = toRect(element.getBoundingClientRect());
  for (let box = element.parentElement; box && box !== dialog.parentElement; box = box.parentElement) {
    let clip = clips.get(box);
    if (clip === undefined) {
      clip = /(auto|scroll|overlay|hidden)/.test(getComputedStyle(box).overflowY)
        ? toRect(box.getBoundingClientRect())
        : null;
      clips.set(box, clip);
    }
    if (clip) shown = intersect(shown, clip);
  }
  return shown;
}

/**
 * The action buttons and other controls of the modal dialog open over the page, kept current while it is open.
 * A drawer is left out, as `dialogInTheWay` leaves it out.
 */
function useDialogObstacles(enabled: boolean) {
  const [obstacles, setObstacles] = useState(NO_DIALOG);
  useEffect(() => {
    if (!enabled) {
      setObstacles(NO_DIALOG);
      return;
    }
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const top = topModalDialog();
        const dialog = top && !top.classList.contains('MuiDrawer-content') ? top : null;
        const clips = new Map<HTMLElement, Rect | null>();
        const rectsOf = (selector: string) =>
          dialog
            ? Array.from(dialog.querySelectorAll<HTMLElement>(selector))
                .map(element => shownRect(element, dialog, clips))
                .filter(hasArea)
            : [];
        const actions = rectsOf(DIALOG_ACTIONS_SELECTOR);
        const controls = rectsOf(DIALOG_CONTROLS_SELECTOR);
        setObstacles(current =>
          sameRects(current.actions, actions) && sameRects(current.controls, controls) ? current : { actions, controls }
        );
      });
    };
    measure();
    const observer = new MutationObserver(measure);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [HIDDEN_ATTR, 'aria-modal', 'style', 'class'],
    });
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    document.addEventListener('transitionend', measure, true);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
      document.removeEventListener('transitionend', measure, true);
    };
  }, [enabled]);
  return obstacles;
}

const readViewport = () => ({ width: window.innerWidth, height: window.innerHeight });

function useViewport() {
  const [viewport, setViewport] = useState(readViewport);
  useEffect(() => {
    const resize = () =>
      setViewport(current => {
        const next = readViewport();
        return current.width === next.width && current.height === next.height ? current : next;
      });
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  return viewport;
}

function useSize(ref: RefObject<HTMLElement | null>) {
  const [size, setSize] = useState({ width: CARD_WIDTH, height: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const { width, height } = el.getBoundingClientRect();
      setSize(current => (current.width === width && current.height === height ? current : { width, height }));
    };
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(el);
    return () => resize.disconnect();
  }, [ref]);
  return size;
}

// An anchor scrolled or panned out of view, as on a canvas that does not scroll, would carry the card with it.
const onScreen = (rect: Rect) =>
  rect.bottom >= 0 && rect.right >= 0 && rect.top <= window.innerHeight && rect.left <= window.innerWidth;

const scrollParent = (element: HTMLElement) => {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const { overflowY } = getComputedStyle(parent);
    if ((overflowY === 'auto' || overflowY === 'scroll') && parent.scrollHeight > parent.clientHeight) return parent;
  }
  return null;
};

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));
const overlap = (a: Rect, b: Rect) =>
  Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
  Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
const pad = (rect: Rect, by: number): Rect => ({
  left: rect.left - by,
  top: rect.top - by,
  right: rect.right + by,
  bottom: rect.bottom + by,
});
const union = (a: Rect, b: Rect | null): Rect =>
  b
    ? {
        left: Math.min(a.left, b.left),
        top: Math.min(a.top, b.top),
        right: Math.max(a.right, b.right),
        bottom: Math.max(a.bottom, b.bottom),
      }
    : a;

export interface PlaceCardInput {
  /** What the card must not cover: the ringed anchor, and the scope it sits in. */
  target: Rect;
  /** What it should rather not cover, such as a toast. */
  obstacles: readonly Rect[];
  card: { width: number; height: number };
  viewport: { width: number; height: number };
  prefer?: TutorialCardSide;
}

/**
 * Where the card goes beside its target. Sides are tried in turn: the step's preferred one, the roomier of
 * below and above, then right and left. A side is taken when the card fits on screen there and covers neither
 * the target nor an obstacle, after sliding past any obstacle in its way; failing that, above or below slid
 * sideways off one. When no place is clear, the card covers as little of the target, then of the obstacles, as
 * it can.
 */
export function placeCard({ target, obstacles, card, viewport, prefer }: PlaceCardInput) {
  const { width: w, height: h } = card;
  const maxLeft = Math.max(EDGE, viewport.width - w - EDGE);
  const maxTop = Math.max(EDGE, viewport.height - h - EDGE);
  const roomBelow = viewport.height - target.bottom >= target.top;
  const order = [prefer, roomBelow ? 'below' : 'above', roomBelow ? 'above' : 'below', 'right', 'left'].filter(
    (side, i, all): side is TutorialCardSide => !!side && all.indexOf(side) === i
  );

  const at = (left: number, top: number): Rect => ({ left, top, right: left + w, bottom: top + h });
  const start = (side: TutorialCardSide): Rect => {
    const alongX = clamp(target.left, EDGE, maxLeft);
    const alongY = clamp(target.top, EDGE, maxTop);
    if (side === 'below') return at(alongX, target.bottom + GAP);
    if (side === 'above') return at(alongX, target.top - GAP - h);
    if (side === 'right') return at(target.right + GAP, alongY);
    return at(target.left - GAP - w, alongY);
  };
  const slidePast = (side: TutorialCardSide, rect: Rect, past: Rect): Rect => {
    if (side === 'below') return at(rect.left, past.bottom + GAP);
    if (side === 'above') return at(rect.left, past.top - GAP - h);
    if (side === 'right') return at(past.right + GAP, rect.top);
    return at(past.left - GAP - w, rect.top);
  };
  const fits = (rect: Rect) => rect.left >= EDGE && rect.top >= EDGE && rect.left <= maxLeft && rect.top <= maxTop;
  const covered = (rect: Rect) => obstacles.reduce((sum, obstacle) => sum + overlap(rect, obstacle), 0);

  const clearOf = (side: TutorialCardSide, from: Rect, slide: TutorialCardSide = side): Rect => {
    let rect = from;
    for (let i = 0; i < obstacles.length; i++) {
      const hit = obstacles.find(obstacle => overlap(rect, obstacle) > 0);
      if (!hit) break;
      rect = slidePast(slide, rect, hit);
    }
    return rect;
  };
  // Last resort before covering anything: above or below the target, but slid sideways off an obstacle too
  // tall to clear upward or downward, such as an answer running past the screen's top.
  const beside = order
    .filter(side => side === 'above' || side === 'below')
    .flatMap(side => (['left', 'right'] as const).map(slide => ({ side, rect: clearOf(side, start(side), slide) })));
  const candidates = [...order.map(side => ({ side, rect: clearOf(side, start(side)) })), ...beside];
  const clear = candidates.find(({ rect }) => fits(rect) && overlap(rect, target) === 0 && covered(rect) === 0);
  if (clear) return { side: clear.side, left: clear.rect.left, top: clear.rect.top };

  const best = candidates
    .map(({ side, rect }) => {
      const shown = at(clamp(rect.left, EDGE, maxLeft), clamp(rect.top, EDGE, maxTop));
      return { side, rect: shown, onTarget: overlap(shown, target), onObstacles: covered(shown) };
    })
    .reduce((a, b) =>
      b.onTarget < a.onTarget || (b.onTarget === a.onTarget && b.onObstacles < a.onObstacles) ? b : a
    );
  return { side: best.side, left: best.rect.left, top: best.rect.top };
}

export interface DockCardInput {
  side: 'left' | 'right';
  card: { width: number; height: number };
  viewport: { width: number; height: number };
  obstacles: readonly Rect[];
}

/**
 * How far above the window's bottom edge a card with no anchor docks: in its corner, or just above whatever
 * there it would cover, as long as it stays on screen.
 */
export function dockCard({ side, card, viewport, obstacles }: DockCardInput): number {
  const { width: w, height: h } = card;
  const left = side === 'left' ? DOCK : viewport.width - DOCK - w;
  let bottom = DOCK;
  for (let i = 0; i < obstacles.length; i++) {
    const top = viewport.height - bottom - h;
    const hit = obstacles.find(obstacle => overlap({ left, top, right: left + w, bottom: top + h }, obstacle) > 0);
    if (!hit) break;
    bottom = viewport.height - hit.top + GAP;
  }
  return Math.min(bottom, Math.max(DOCK, viewport.height - h - EDGE));
}

export interface HoldCardInput {
  /** Where the previous step's card sat, or null before any card has been shown. */
  held: Rect | null;
  /** The ringed anchor, or null when the step has none on screen. */
  target: Rect | null;
  /** What the card must not cover: the step's avoided elements, and any open dialog's controls. */
  obstacles: readonly Rect[];
  card: { width: number; height: number };
  viewport: { width: number; height: number };
}

/**
 * The top-left corner for a card that stays where the previous step's card was, or null when that spot is
 * off screen or would cover the target or an obstacle, so the step's own placement decides. A card that grew or
 * shrank is kept by its top edge, else by its bottom edge, so one docked low grows upward instead of giving way.
 */
export function holdCard({ held, target, obstacles, card, viewport }: HoldCardInput) {
  if (!held) return null;
  const { left } = held;
  const clear = (top: number) => {
    const rect = { left, top, right: left + card.width, bottom: top + card.height };
    const fits =
      left >= EDGE && top >= EDGE && rect.right <= viewport.width - EDGE && rect.bottom <= viewport.height - EDGE;
    return fits && !(target && overlap(rect, target) > 0) && !obstacles.some(obstacle => overlap(rect, obstacle) > 0);
  };
  const top = [held.top, held.bottom - card.height].find(clear);
  return top === undefined ? null : { left, top };
}

export interface DockOverDialogInput {
  /** The side to try first, then the other. */
  side: 'left' | 'right';
  card: { width: number; height: number };
  viewport: { width: number; height: number };
  /** What the card must not cover: the dialog's action buttons and what the step avoids. */
  actions: readonly Rect[];
  /** What it should rather not cover: the dialog's other controls, one of which the step may be asking for. */
  controls: readonly Rect[];
}

/**
 * Where a card with no anchor on screen docks while a dialog is open over the page: on the first side, then the
 * other, as low as it sits clear of the dialog's actions and controls; failing that, clear of the actions and
 * covering as little of the controls as it can.
 */
export function dockOverDialog({ side, card, viewport, actions, controls }: DockOverDialogInput) {
  const sides = side === 'left' ? (['left', 'right'] as const) : (['right', 'left'] as const);
  const options = sides.flatMap(dock =>
    [[...actions, ...controls], actions].map(obstacles => {
      const bottom = dockCard({ side: dock, card, viewport, obstacles });
      const left = dock === 'left' ? DOCK : viewport.width - DOCK - card.width;
      const top = viewport.height - bottom - card.height;
      const docked = { left, top, right: left + card.width, bottom: top + card.height };
      const covers = (rects: readonly Rect[]) => rects.reduce((sum, rect) => sum + overlap(docked, rect), 0);
      return { side: dock, bottom, onActions: covers(actions), onControls: covers(controls) };
    })
  );
  const best = options.reduce((a, b) =>
    b.onActions < a.onActions || (b.onActions === a.onActions && b.onControls < a.onControls) ? b : a
  );
  return { side: best.side, bottom: best.bottom };
}

/** A screen edge, or `beside`: just above the target, or just below one in the screen's top half. */
export type PhoneEdge = 'top' | 'bottom' | 'beside';

export interface DockPhoneCardInput {
  target: Rect;
  obstacles: readonly Rect[];
  card: { width: number; height: number };
  viewport: { width: number; height: number };
  /** The edge the card already sits on this step. */
  current?: PhoneEdge;
  /** Where the screen's fixed top bar ends; a top-docked card starts below it. */
  topInset?: number;
}

/** Where a full-width phone card's top sits on `edge`. */
export function phoneCardTop(
  edge: PhoneEdge,
  { target, card, viewport, topInset = 0 }: Omit<DockPhoneCardInput, 'obstacles' | 'current'>
): number {
  if (edge === 'top') return topInset + EDGE;
  if (edge === 'bottom') return viewport.height - EDGE - card.height;
  return target.top > viewport.height / 2 ? target.top - GAP - card.height : target.bottom + GAP;
}

/**
 * Which edge a full-width card docks to on a phone. It keeps its edge while that stays clear of the target and of
 * the obstacles, or while it stays clear of the target and no other spot is clear of both (so it does not jump as
 * the user scrolls). Else it moves to a clear edge, preferring the bottom and one clear of the obstacles too, such as
 * the top when an opened nav drawer brings its account button up under a bottom card. When each clear edge covers an
 * obstacle, such as the answer above a short conversation's composer, it docks beside the target if that spot is
 * on screen and clear of both. With neither edge clear (an answer taller than the screen) it stays put, so it does
 * not jump as the user scrolls the target under it.
 */
export function dockPhoneCard(input: DockPhoneCardInput): PhoneEdge {
  const { target, obstacles, card, viewport, current, topInset = 0 } = input;
  const at = (edge: PhoneEdge): Rect => {
    const top = phoneCardTop(edge, input);
    return { left: EDGE, top, right: viewport.width - EDGE, bottom: top + card.height };
  };
  const fitsOn = (edge: PhoneEdge) => at(edge).top >= topInset + EDGE && at(edge).bottom <= viewport.height - EDGE;
  const onTarget = (edge: PhoneEdge) => overlap(at(edge), target);
  const onObstacles = (edge: PhoneEdge) => obstacles.some(obstacle => overlap(at(edge), obstacle) > 0);
  const clear = (['bottom', 'top'] as const).filter(edge => onTarget(edge) === 0);
  const clean = clear.find(edge => !onObstacles(edge));
  const besideClean = fitsOn('beside') && onTarget('beside') === 0 && !onObstacles('beside');
  if (current && onTarget(current) === 0 && (current !== 'beside' || fitsOn(current))) {
    if (!onObstacles(current) || (!clean && !besideClean)) return current;
  }
  if (clean) return clean;
  if (besideClean) return 'beside';
  if (clear.length > 0) return clear[0];
  return current === 'top' || current === 'bottom' ? current : onTarget('top') < onTarget('bottom') ? 'top' : 'bottom';
}

interface StepPillProps {
  label: string | undefined;
  side: 'left' | 'right';
  viewport: { width: number; height: number };
  avoided: readonly Rect[];
  onShow: () => void;
}

/** What a hidden card leaves behind: its step count, docked clear of what the step avoids. Pressing it reopens the card. */
function StepPill({ label, side, viewport, avoided, onShow }: StepPillProps) {
  const ref = useRef<HTMLButtonElement>(null);
  const size = useSize(ref);
  useEffect(() => ref.current?.focus(), []);
  return (
    <Button
      ref={ref}
      size="sm"
      variant="solid"
      color="primary"
      onClick={onShow}
      {...a11y({ ariaLabel: `Show tutorial card${label ? `, ${label}` : ''}` })}
      data-testid="tutorial-coach-pill"
      sx={{
        position: 'fixed',
        [side]: realPx(DOCK),
        bottom: realPx(dockCard({ side, card: size, viewport, obstacles: avoided })),
        borderRadius: 'xl',
        boxShadow: 'md',
        zIndex: LAYER,
      }}
    >
      {label ?? 'Tutorial'}
    </Button>
  );
}

export interface CoachMarkProps {
  /** Changes per step, so focus moves to the new step's button. */
  stepKey: string;
  body: string;
  title?: string;
  anchor?: string;
  anchorScope?: string;
  /** The side of the anchor to try first. With no anchor on screen, `left` docks the card bottom-left. */
  placement?: TutorialCardSide;
  /** A CSS selector for what the card keeps clear of, beside its anchor or, with none, where it docks. */
  avoid?: string;
  /** Stay where the previous step's card was while that spot is clear of the target and what the step avoids. */
  keepPosition?: boolean;
  /** Card width in px; the default suits a short body. */
  width?: number;
  /** Opens the card over the middle of the page, on a scrim, in place of beside an anchor. */
  panel?: boolean;
  /** The step reports its action done; a card hidden to its pill comes back to say what is next. */
  done?: boolean;
  onLeave: () => void;
  /** False on a card that ends the module (its own Done finishes it), which then offers no "Leave tutorial". */
  offerLeave?: boolean;
  onShowSteps?: () => void;
  /** Offered as "Skip step" beside Leave; absent, the card offers no skip. */
  onSkip?: () => void;
  /** Where this step sits in its module, shown as "Step 2 of 15". */
  progress?: { index: number; count: number };
  /** Shown in place of the step count on a card that has none. */
  heading?: string;
  children?: ReactNode;
}

/**
 * The tutorial's card, pointing at the step's anchor with a ring around it. Deliberately non-modal: the
 * page stays usable underneath, so the user can look around or leave by sending a message themselves.
 * Close and Escape only tuck the card into a pill for this step, to read what it covers; leaving is its own
 * labelled action. The card stays mounted while hidden, so the step keeps hearing the events it waits on.
 * A panel card is the exception: it closes the module, so it sits on a scrim and is modal, and its close
 * and Escape leave rather than hide.
 */
export function CoachMark({
  stepKey,
  body,
  title,
  anchor,
  anchorScope,
  placement,
  avoid,
  keepPosition = false,
  width: cardWidth = CARD_WIDTH,
  panel = false,
  done = false,
  onLeave,
  offerLeave = true,
  onShowSteps,
  onSkip,
  progress,
  heading,
  children,
}: CoachMarkProps) {
  const titleId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const { element, rect: anchorRect, scopeRect } = useAnchorRect(panel ? undefined : anchor, anchorScope, stepKey);
  const rect = anchorRect && onScreen(anchorRect) ? anchorRect : null;
  const { covered, holder, modalRoot } = useOverlays(element);
  // With the anchor in an open nav drawer, what the drawer hides (the chat's answer) is no obstacle to the card.
  const avoided = useRects(avoid, holder);
  // The card and pill render into `layer`, which sits in `home` (where the card renders) or, while a modal dialog
  // is open, in that modal's root: a Joy Modal hides its siblings from assistive tech, so the card has to move in.
  // Moving the node, not the portal's target, keeps the step inside the card from remounting.
  // While moved, React also bubbles card events (clicks, keys) up through the modal's own React parents.
  const [layer] = useState(() => {
    const div = document.createElement('div');
    div.style.display = 'contents';
    return div;
  });
  const homeRef = useRef<HTMLDivElement>(null);
  // Declared before useSize, so the card is attached when it is first measured.
  useLayoutEffect(() => {
    const into = modalRoot ?? homeRef.current;
    if (into && layer.parentElement !== into) into.appendChild(layer);
  }, [layer, modalRoot]);
  useLayoutEffect(() => () => layer.remove(), [layer]);
  const card = useSize(cardRef);
  const viewport = useViewport();
  const anchorRef = useRef<HTMLElement | null>(null);
  // eslint-disable-next-line react-hooks/refs -- effects and handlers read the latest anchor without re-subscribing
  anchorRef.current = element;
  const [hidden, setHidden] = useState(false);
  // Keyed by step and anchor, so a step that moves its anchor mid-step pulses the new target too.
  const pulseKey = `${stepKey}|${anchorScope ?? ''}|${anchor ?? ''}`;
  const [pressedFor, setPressedFor] = useState<string | null>(null);
  const pressed = pressedFor === pulseKey;
  // Reset during render, not in an effect, so a new or revisited step never paints a frame as a pill. A step
  // turning done resets it too: its doneBody, or the Next it now offers, is in the card, and the pill says nothing.
  const hiddenKey = done ? `${stepKey}:done` : stepKey;
  const [hiddenStep, setHiddenStep] = useState(hiddenKey);
  if (hiddenStep !== hiddenKey) {
    setHiddenStep(hiddenKey);
    setHidden(false);
  }
  // An open nav drawer over the page covers the card, unless the step points into it.
  const veiled = covered && !panel;
  const toasts = useRects(rect ? TOAST_SELECTOR : undefined);
  const answers = useRects(rect ? LATEST_ANSWER_SELECTOR : undefined, holder);
  const notes = useRects(rect ? COMPOSER_NOTE_SELECTOR : undefined, holder);
  const drawerAccount = useRects(rect ? DRAWER_ACCOUNT_SELECTOR : undefined);
  // Measured before the card hides, so the pill's first frame already sits clear of them.
  const pillAvoided = useRects(panel ? undefined : PILL_AVOID_SELECTOR);
  const topBars = useRects(panel ? undefined : COACH_TOP_BAR_SELECTOR);

  useEffect(() => {
    // A step that waits on the page has no button of its own; focus stays where the user is working.
    // A panel is modal, so focus has to enter it even when it offers no primary button. preventScroll
    // keeps a long card (a panel, or one capped at half a phone screen) opening at its top rather than at
    // a button low down in it. A hidden card cannot take focus, so it takes it when the drawer over it closes.
    // Nor does it take focus from a dialog the user is working in; Tab reaches the card from there.
    if (veiled || topModalDialog()?.contains(document.activeElement)) return;
    const primary = cardRef.current?.querySelector<HTMLElement>('[data-tutorial-primary]');
    const target = primary ?? (panel ? cardRef.current : null);
    target?.focus({ preventScroll: true });
  }, [stepKey, panel, veiled]);

  // The ring pulses until the user presses its target; `click` also covers a keyboard press.
  useEffect(() => {
    if (!element) return;
    const press = () => setPressedFor(pulseKey);
    element.addEventListener('click', press, true);
    return () => element.removeEventListener('click', press, true);
  }, [element, pulseKey]);

  // An anchor that is only a wrapper (the shelf's verb + chevron pair) hands focus to the control inside it.
  useEffect(
    () => () => {
      const anchorElement = anchorRef.current;
      const focusable =
        anchorElement && anchorElement.tabIndex < 0
          ? anchorElement.querySelector<HTMLElement>('[tabindex="0"], button, a[href]')
          : anchorElement;
      // Focus inside the card falls to the body when it detaches; focus the user put elsewhere stays.
      if (document.activeElement === document.body || !document.activeElement) focusable?.focus?.();
    },
    []
  );

  // Read from the page, not from `hidden`: the pill focuses itself on mount, before this effect could re-run.
  useEffect(() => {
    if (panel || veiled) return;
    return bridgeDialogFocus(
      () => document.querySelector<HTMLElement>('[data-testid="tutorial-coach-pill"]') ?? cardRef.current
    );
  }, [panel, veiled]);

  const onLeaveRef = useRef(onLeave);
  // eslint-disable-next-line react-hooks/refs -- the panel's key handler must call the latest onLeave
  onLeaveRef.current = onLeave;

  useEffect(() => {
    if (!panel) return;
    // Listens on the document, not the card: a click on the scrim or anything else that drops focus to
    // the page behind must not let Tab walk out of a dialog that declares itself modal, or Escape stop
    // closing it.
    const onDocumentKeyDown = (event: globalThis.KeyboardEvent) => {
      const cardElement = cardRef.current;
      if (!cardElement) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onLeaveRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const stops = Array.from(cardElement.querySelectorAll<HTMLElement>(FOCUSABLE));
      const first = stops[0] ?? cardElement;
      const last = stops[stops.length - 1] ?? cardElement;
      const active = document.activeElement;
      const outside = !cardElement.contains(active);
      const wraps = event.shiftKey ? active === first || active === cardElement : active === last;
      if (!outside && !wraps) return;
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    };
    document.addEventListener('keydown', onDocumentKeyDown, true);
    return () => document.removeEventListener('keydown', onDocumentKeyDown, true);
  }, [panel]);

  // Keyboard focus follows the card into the pill (StepPill focuses itself) and back.
  const hide = () => setHidden(true);
  const show = () => {
    setHidden(false);
    requestAnimationFrame(() => {
      const shown = cardRef.current;
      (
        shown?.querySelector<HTMLElement>('[data-tutorial-primary]') ??
        shown?.querySelector<HTMLElement>('[data-testid="tutorial-coach-hide"]')
      )?.focus({ preventScroll: true });
    });
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    hide();
  };

  // Where the card last sat, and where it sat as this step began: the spot a keepPosition step holds.
  const shownAt = useRef<{ stepKey: string; rect: Rect } | null>(null);
  const carriedIn = useRef<{ stepKey: string; rect: Rect | null } | null>(null);
  const dockSide = placement === 'left' ? 'left' : 'right';
  // A dialog over the page that the step's anchor is not in: the card docks clear of what the step has the
  // user press there, rather than in its corner over the dialog's footer.
  const dialog = useDialogObstacles(!panel && !rect);
  // By content, not against NO_DIALOG: a dialog that has closed leaves fresh empty arrays behind, and the card
  // belongs back in its corner then, exactly as before one was ever open.
  const noDialog = !dialog.actions.length && !dialog.controls.length;
  const docked =
    rect || noDialog
      ? { side: dockSide, bottom: rect ? 0 : dockCard({ side: dockSide, card, viewport, obstacles: avoided }) }
      : dockOverDialog({
          side: dockSide,
          card,
          viewport,
          actions: [...dialog.actions, ...avoided],
          controls: dialog.controls,
        });
  const { bottom } = docked;
  let position: { left: number; top: number } | { left: number; bottom: number } | { right: number; bottom: number } =
    docked.side === 'left' ? { left: DOCK, bottom } : { right: DOCK, bottom };
  const phone = viewport.width < PHONE_WIDTH;
  const target = rect ? union(pad(rect, RING_PAD), scopeRect) : null;
  const obstacles = [...toasts, ...avoided, ...answers, ...notes, ...drawerAccount];
  // Kept per step and anchor, so dockPhoneCard can hold the card on its edge while the user scrolls.
  const [phoneDock, setPhoneDock] = useState<{ key: string; edge: PhoneEdge } | null>(null);
  const currentEdge = phoneDock?.key === pulseKey ? phoneDock.edge : undefined;
  const topInset = Math.max(0, ...topBars.filter(bar => bar.top <= 0).map(bar => bar.bottom));
  const edge =
    phone && target ? dockPhoneCard({ target, obstacles, card, viewport, current: currentEdge, topInset }) : undefined;
  // Claimed once the target holds still, so an anchor still sliding in (a sheet opening) does not hold the card
  // on the edge it passed through.
  const targetTop = target?.top;
  const targetBottom = target?.bottom;
  useEffect(() => {
    if (!edge || edge === currentEdge) return;
    const claim = window.setTimeout(() => setPhoneDock({ key: pulseKey, edge }), QUIET_MS);
    return () => clearTimeout(claim);
  }, [edge, currentEdge, pulseKey, targetTop, targetBottom]);
  // A phone card docked on top lies over the answer whenever the answer reaches up under it, as one the list
  // has followed to its end does. Scroll the answer's start to just below the card, once per step, so the user
  // reads it from the top and their own scrolling afterwards is left alone.
  const nudgedFor = useRef<string | null>(null);
  useEffect(() => {
    // Not under an open nav drawer the anchor is in: the answer is hidden there, and scrolling it is no help.
    if (currentEdge !== 'top' || hidden || veiled || holder || nudgedFor.current === pulseKey) return;
    const cardBox = cardRef.current?.getBoundingClientRect();
    const answer = document.querySelector<HTMLElement>(LATEST_ANSWER_SELECTOR);
    if (!cardBox || !answer) return;
    const answerBox = answer.getBoundingClientRect();
    if (answerBox.bottom <= cardBox.top || answerBox.top >= cardBox.bottom + GAP) return;
    nudgedFor.current = pulseKey;
    scrollParent(answer)?.scrollBy({ top: answerBox.top - cardBox.bottom - GAP });
  }, [currentEdge, hidden, veiled, holder, pulseKey, answers]);
  if (edge && target) {
    position =
      edge === 'bottom'
        ? { left: EDGE, bottom: EDGE }
        : { left: EDGE, top: phoneCardTop(edge, { target, card, viewport, topInset }) };
  } else if (target) {
    const { left, top } = placeCard({ target, obstacles, card, viewport, prefer: placement });
    position = { left, top };
  }
  // The spot the previous step's card was last shown in, frozen once per step so the card does not chase its own
  // latest spot; the effect below keeps the latest one current. Refs are read in render so a new step's first paint
  // is already in place.
  /* eslint-disable react-hooks/refs */
  if (carriedIn.current?.stepKey !== stepKey) carriedIn.current = { stepKey, rect: shownAt.current?.rect ?? null };
  const held = keepPosition && !phone && !panel ? carriedIn.current.rect : null;
  const stayed = holdCard({
    held,
    target,
    obstacles: [...obstacles, ...dialog.actions, ...dialog.controls],
    card,
    viewport,
  });
  /* eslint-enable react-hooks/refs */
  if (stayed) position = stayed;
  const positionKey = JSON.stringify(position);
  useLayoutEffect(() => {
    const box = cardRef.current;
    if (!box || hidden || veiled || panel || phone) return;
    const { left, top, right, bottom } = box.getBoundingClientRect();
    shownAt.current = { stepKey, rect: { left, top, right, bottom } };
    // positionKey and the card size re-measure the card when it moves or resizes
  }, [stepKey, positionKey, card.width, card.height, hidden, veiled, panel, phone]);
  const label = progress ? `Step ${progress.index} of ${progress.count}` : heading;
  const frame = panel
    ? {
        top: '50%',
        left: '50%',
        transform: 'translate(-50%, -50%)',
        width: `min(${PANEL_WIDTH}px, calc(100vw - ${EDGE * 2}px))`,
        maxHeight: `calc(100dvh - ${EDGE * 2}px)`,
        overflowY: 'auto',
        p: { xs: 2, sm: 3 },
      }
    : {
        ...Object.fromEntries(Object.entries(position).map(([side, offset]) => [side, realPx(offset)])),
        width: edge ? `calc(100vw - ${EDGE * 2}px)` : `min(${cardWidth}px, calc(100vw - ${EDGE * 2}px))`,
        // At most half a phone screen, so the other half always shows the page.
        ...(phone ? { maxHeight: `calc(50dvh - ${EDGE}px)`, overflowY: 'auto' as const } : {}),
        p: 2,
      };

  return (
    <>
      {panel && (
        <Box
          data-testid="tutorial-panel-scrim"
          {...a11y({ ariaHidden: true })}
          // A click on the scrim would otherwise move focus to the page behind the modal panel.
          onMouseDown={event => event.preventDefault()}
          sx={{ position: 'fixed', inset: 0, bgcolor: 'rgba(0, 0, 0, 0.45)', zIndex: LAYER }}
        />
      )}
      {rect && !veiled && (
        <Box
          data-testid="tutorial-anchor-ring"
          data-pulsing={pressed ? undefined : 'true'}
          {...a11y({ ariaHidden: true })}
          sx={{
            position: 'fixed',
            top: realPx(rect.top - RING_PAD),
            left: realPx(rect.left - RING_PAD),
            width: realPx(rect.right - rect.left + RING_PAD * 2),
            height: realPx(rect.bottom - rect.top + RING_PAD * 2),
            border: '2px solid',
            borderColor: 'primary.solidBg',
            borderRadius: 'md',
            pointerEvents: 'none',
            zIndex: LAYER,
            ...(pressed
              ? {}
              : {
                  animation: `${ringPulse} 1.6s ease-out infinite`,
                  '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
                }),
          }}
        />
      )}
      <Box ref={homeRef} data-testid="tutorial-coach-home" sx={{ display: 'contents' }} />
      {createPortal(
        <>
          <Sheet
            ref={cardRef}
            role="dialog"
            {...a11y({
              ...(title ? { ariaLabelledby: titleId } : { ariaLabel: 'Tutorial' }),
              ariaModal: panel || undefined,
            })}
            data-testid="tutorial-coach-card"
            variant="outlined"
            // The panel's keys are handled on the document (see the effect above).
            onKeyDown={panel ? undefined : onKeyDown}
            tabIndex={panel ? -1 : undefined}
            data-layout={panel ? 'panel' : undefined}
            sx={{
              position: 'fixed',
              ...frame,
              // Not display:none, so the card keeps its measured size and returns where it belongs.
              ...(hidden || veiled ? { visibility: 'hidden', pointerEvents: 'none' } : {}),
              // Its own surface, so the card does not read as one more panel or canvas node of the app: the
              // selected session row's tint, laid over the opaque surface since the tint itself is translucent.
              // The tint is the host theme's own token; Joy's default theme (as in unit tests) has no such palette.
              background: theme => {
                const surface = theme.vars.palette.background.surface;
                const tint: string | undefined = theme.palette.notebooklist?.focusedBackground;
                return tint ? `linear-gradient(${tint}, ${tint}), ${surface}` : surface;
              },
              borderColor: 'neutral.outlinedBorder',
              borderRadius: 'md',
              boxShadow: 'lg',
              zIndex: LAYER,
            }}
          >
            <Stack direction="row" alignItems="flex-start" gap={1}>
              <Stack gap={0.75} sx={{ flex: 1, minWidth: 0 }}>
                {onShowSteps ? (
                  <Button
                    size="sm"
                    variant="plain"
                    color="neutral"
                    onClick={onShowSteps}
                    data-testid="tutorial-coach-steps"
                    sx={{
                      alignSelf: 'flex-start',
                      minHeight: 0,
                      px: 0.5,
                      py: 0.25,
                      mx: -0.5,
                      fontSize: 'xs',
                      fontWeight: 'md',
                    }}
                  >
                    {label ?? 'Steps'}
                  </Button>
                ) : (
                  label && (
                    <Typography level="body-xs" data-testid="tutorial-coach-progress">
                      {label}
                    </Typography>
                  )
                )}
                {title && (
                  <Typography
                    id={titleId}
                    level={panel ? 'h3' : 'title-sm'}
                    sx={{ whiteSpace: 'pre-line', textWrap: 'balance' }}
                  >
                    {title}
                  </Typography>
                )}
                <Typography level={panel ? 'body-md' : 'body-sm'}>{body}</Typography>
              </Stack>
              {panel ? (
                <IconButton
                  size="sm"
                  variant="plain"
                  {...a11y({ ariaLabel: 'Leave tutorial' })}
                  data-testid="tutorial-coach-leave"
                  onClick={onLeave}
                >
                  <CloseIcon fontSize="small" />
                </IconButton>
              ) : (
                <IconButton
                  size="sm"
                  variant="plain"
                  {...a11y({ ariaLabel: 'Hide card' })}
                  data-testid="tutorial-coach-hide"
                  onClick={hide}
                >
                  <CloseIcon fontSize="small" />
                </IconButton>
              )}
            </Stack>
            {children && <Box sx={{ mt: 1.5, '&:empty': { display: 'none' } }}>{children}</Box>}
            {!panel && (onSkip || offerLeave) && (
              <Stack direction="row" justifyContent="flex-end" gap={onSkip ? 1.5 : undefined} sx={{ mt: 1 }}>
                {onSkip && (
                  <Button
                    size="sm"
                    variant="plain"
                    color="neutral"
                    onClick={onSkip}
                    data-testid="tutorial-coach-skip"
                    sx={{ minHeight: 0, px: 0.5, py: 0.25, fontSize: 'xs', fontWeight: 'md' }}
                  >
                    Skip step
                  </Button>
                )}
                {offerLeave && (
                  <Button
                    size="sm"
                    variant="plain"
                    color="neutral"
                    onClick={onLeave}
                    data-testid="tutorial-coach-leave"
                    sx={{ minHeight: 0, px: 0.5, py: 0.25, mr: -0.5, fontSize: 'xs', fontWeight: 'md' }}
                  >
                    Leave tutorial
                  </Button>
                )}
              </Stack>
            )}
          </Sheet>
          {hidden && !veiled && (
            <StepPill
              label={label}
              side={dockSide}
              viewport={viewport}
              avoided={[...pillAvoided, ...avoided, ...dialog.actions]}
              onShow={show}
            />
          )}
        </>,
        layer
      )}
    </>
  );
}
