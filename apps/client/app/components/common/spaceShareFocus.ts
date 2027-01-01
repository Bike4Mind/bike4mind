/**
 * Whether a finished share or removal may move focus. An ancestor of the section counts as lost focus:
 * a modal's focus trap pulls focus to its own container once the focused button is disabled.
 */
export function mayTakeFocus(startedBy: Element | null, section: Element | null): boolean {
  const focused = document.activeElement;
  return !focused || !focused.isConnected || focused === startedBy || focused.contains(section);
}
