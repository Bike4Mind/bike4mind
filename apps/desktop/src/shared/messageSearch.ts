/**
 * Whether the sidebar search reads message text when the user has never set the preference.
 * Flipping it turns message search on for everyone who has not chosen; an explicit choice wins.
 */
export const MESSAGE_SEARCH_DEFAULT = false;

export function resolveMessageSearch(stored?: boolean): boolean {
  return stored ?? MESSAGE_SEARCH_DEFAULT;
}
