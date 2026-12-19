// Explore's layout follows the page's own width, not the window's: the app sidebar takes a varying share of it.
// The page root is the `explore` size container; the widths keep the issue's ~1100px desktop layout.
export const EXPLORE_CONTAINER = 'explore';

/** Wide enough for the spotlight's picture and text side by side. */
export const SPOTLIGHT_SIDE_BY_SIDE_QUERY = `@container ${EXPLORE_CONTAINER} (min-width: 44rem)`;
/** Wide enough for the tabs and the period segment on one row. */
export const BAR_ROW_QUERY = `@container ${EXPLORE_CONTAINER} (min-width: 46rem)`;
/** Wide enough for the rail beside the grid. */
export const TWO_COLUMN_QUERY = `@container ${EXPLORE_CONTAINER} (min-width: 60rem)`;
