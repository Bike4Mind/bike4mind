// Explore's layout follows the page's own width, not the window's: the app sidebar takes a varying share of it.
// The page root is the `explore` size container.
export const EXPLORE_CONTAINER = 'explore';

const above = (width: string) => `@container ${EXPLORE_CONTAINER} (min-width: ${width})`;

/** Below this the page uses its phone layout: one column, rows that scroll sideways. */
export const ROW_QUERY = above('46rem');
/** Wide enough for four cards in a row (see gridSx) and for previews in the stage's ranked list. */
export const FOUR_COLUMN_QUERY = above('58rem');

/** Keeps text for a screen reader where there is no room to show it. */
export const visuallyHiddenSx = {
  position: 'absolute',
  width: '1px',
  height: '1px',
  overflow: 'hidden',
  clipPath: 'inset(50%)',
  whiteSpace: 'nowrap',
} as const;
