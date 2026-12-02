import type { TutorialStep } from '@bike4mind/common';

/** Must stay in sync with CoachMark's card and pill testids. */
const COACH = '[data-testid="tutorial-coach-card"], [data-testid="tutorial-coach-pill"]';

/**
 * The focus sentinels @mui/base's FocusTrap puts either side of a Joy Modal's content (their testids are its own;
 * checked against @mui/base 5.0.0-beta.40, so recheck on upgrade). Tab lands on one when it leaves the dialog's
 * first or last control, and the trap sends focus on to the other end.
 */
const SENTINEL_START = 'sentinelStart';
const SENTINEL_END = 'sentinelEnd';

// Joy keeps a Drawer, and a Modal kept mounted, in the page while closed, and such a root can lose aria-hidden.
// Must stay in sync with CoachMark's CLOSED_MODAL_ROOT.
const CLOSED_MODAL_ROOT = '.MuiModal-hidden, .MuiDrawer-hidden';

/**
 * The modal dialog the user is working in: the topmost open one outside the coach card. A Joy Modal hides its
 * siblings from assistive tech while open, so one stacked under another, or kept mounted while closed, is skipped.
 * A closed root that lost its aria-hidden is skipped by its class.
 */
export function topModalDialog(): HTMLElement | null {
  const open = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]')).filter(
    dialog => !dialog.closest(`[aria-hidden="true"], ${CLOSED_MODAL_ROOT}, ${COACH}`)
  );
  return open[open.length - 1] ?? null;
}

/** Whether `step` points into `dialog`, by its anchor or by what its card avoids, so it expects the dialog open. */
export function stepTargetsDialog(step: TutorialStep, dialog: Element): boolean {
  try {
    if (step.anchor) {
      const selector = `${step.anchorScope ? `${step.anchorScope} ` : ''}[data-testid="${CSS.escape(step.anchor)}"]`;
      if (Array.from(document.querySelectorAll(selector)).some(element => dialog.contains(element))) return true;
    }
    return Boolean(step.avoid && dialog.querySelector(step.avoid));
  } catch {
    return false;
  }
}

/**
 * Whether a modal dialog is open that `next` does not point into, so moving on now would leave it behind. A Joy
 * Drawer (the phone menu, side sheets) is modal too but does not hold the tour back.
 */
export function dialogInTheWay(next: TutorialStep | undefined): boolean {
  const dialog = next ? topModalDialog() : null;
  return Boolean(dialog && next && !dialog.classList.contains('MuiDrawer-content') && !stepTargetsDialog(next, dialog));
}

/** Tab stops inside the coach card; the card's Tab wrap in CoachMark.tsx and the dialog bridge here share it. */
export const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const tabStops = (region: HTMLElement): HTMLElement[] =>
  region.matches(FOCUSABLE) ? [region] : Array.from(region.querySelectorAll<HTMLElement>(FOCUSABLE));

const sentinelOf = (target: EventTarget | null): string | null =>
  target instanceof HTMLElement && target.tabIndex === 0 ? target.getAttribute('data-testid') : null;

/** Whether a FocusTrap is active around `dialog`: its sentinels sit beside the content it wraps. */
function trapped(dialog: HTMLElement): boolean {
  for (let node = dialog.parentElement; node; node = node.parentElement) {
    if (Array.from(node.children).some(child => sentinelOf(child) === SENTINEL_START)) return true;
  }
  return false;
}

/** Focuses the first of `controls` that takes it: one hidden by CSS (a close button shown only on wide screens) refuses. */
function focusFirst(controls: readonly HTMLElement[]): boolean {
  for (const control of controls) {
    control.focus();
    if (document.activeElement === control) return true;
  }
  return false;
}

/**
 * Joins the coach card to the Tab cycle of a modal dialog open under it, so its Next, Skip and Leave stay reachable
 * by keyboard: Tab past the dialog's last control goes to the card, and Tab past the card's last goes back to the
 * dialog's first (Shift+Tab the other way). Focus on the card is kept from reaching the dialog's focus trap, which
 * would pull it back; inside the dialog, the trap works as before. `region` is the card, or the pill while the card
 * is tucked away, and null while neither can take focus. Returns the cleanup.
 */
export function bridgeDialogFocus(region: () => HTMLElement | null): () => void {
  // Capture, before the trap's own listener sees the sentinel take focus.
  const onFocusIn = (event: FocusEvent) => {
    const sentinel = sentinelOf(event.target);
    if (sentinel !== SENTINEL_START && sentinel !== SENTINEL_END) return;
    const modal = (event.target as HTMLElement).parentElement;
    const dialog = topModalDialog();
    const from = event.relatedTarget;
    if (!modal || !dialog || !modal.contains(dialog) || !(from instanceof Node) || !modal.contains(from)) return;
    if (sentinelOf(from) === SENTINEL_START || sentinelOf(from) === SENTINEL_END) return;
    const card = region();
    const stops = card ? tabStops(card) : [];
    if (sentinel === SENTINEL_START) stops.reverse();
    if (focusFirst(stops)) event.stopPropagation();
  };

  // On the body, bubbling: past React's own listeners in the card, short of the trap's on the document.
  const onCardFocusIn = (event: FocusEvent) => {
    const card = region();
    if (!card || !(event.target instanceof Node) || !card.contains(event.target)) return;
    const dialog = topModalDialog();
    if (dialog && trapped(dialog)) event.stopPropagation();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Tab') return;
    const card = region();
    const active = document.activeElement;
    if (!card || !active || !card.contains(active)) return;
    const dialog = topModalDialog();
    if (!dialog) return;
    const stops = tabStops(card);
    const edge = event.shiftKey ? stops[0] : stops[stops.length - 1];
    if (active !== edge) return;
    event.preventDefault();
    const inside = tabStops(dialog);
    if (event.shiftKey) inside.reverse();
    if (!focusFirst(inside)) dialog.focus();
  };

  document.addEventListener('focusin', onFocusIn, true);
  document.body.addEventListener('focusin', onCardFocusIn);
  document.addEventListener('keydown', onKeyDown, true);
  return () => {
    document.removeEventListener('focusin', onFocusIn, true);
    document.body.removeEventListener('focusin', onCardFocusIn);
    document.removeEventListener('keydown', onKeyDown, true);
  };
}
