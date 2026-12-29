// Color primitives moved to the canonical @bike4mind/design-tokens package so
// every first-party client derives from one source. This module re-exports
// them so the many existing import sites keep working; new code may import
// from either place.
import { green } from '@bike4mind/design-tokens';

export {
  brand,
  gray,
  green,
  red,
  orange,
  blue,
  teal,
  purple,
  cyan,
  pink,
  gold,
  brandAlpha,
  grayAlpha,
  greenAlpha,
  tealAlpha,
  whiteAlpha,
  blackAlpha,
  redAlpha,
  purpleAlpha,
  orangeAlpha,
  cyanAlpha,
  pinkAlpha,
  blueAlpha,
  goldAlpha,
  unique,
} from '@bike4mind/design-tokens';

/** Status text on a surface: green[800] is too light to read in light mode, so it takes the darker step. */
export const statusGreenText = (mode: 'light' | 'dark') => (mode === 'dark' ? green[800] : green[950]);
