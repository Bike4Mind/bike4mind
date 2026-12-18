// Joy's Select, Autocomplete and Menu portal their popup but keep it in the dialog's React tree, so the Escape
// that closes the popup also reaches the Modal's onClose. Only popup triggers match, not plain disclosures.
const OPEN_POPUP_SELECTOR = [
  '[role="combobox"][aria-expanded="true"]',
  '[aria-haspopup="menu"][aria-expanded="true"]',
  '[role="listbox"]',
  '[role="menu"]',
].join(', ');

/** True when an Escape keydown came from an open Select, Autocomplete or Menu rather than the dialog itself. */
export const isEscapeFromOpenListbox = (event: unknown): boolean => {
  const target = (event as { target?: unknown } | null)?.target;
  return target instanceof Element && !!target.closest(OPEN_POPUP_SELECTOR);
};
