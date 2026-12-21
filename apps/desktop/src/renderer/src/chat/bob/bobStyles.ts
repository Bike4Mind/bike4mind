import type { SxProps } from '@mui/joy/styles/types';

export type BobMode = 'dark' | 'light';
export type BobTone = 'good' | 'bad' | 'warn' | 'quiet';

const DARK = {
  page: '#050506',
  app: '#101216',
  s1: '#12151b',
  s2: '#0a0b0e',
  s3: '#060708',
  panel: '#161a1f',
  'panel-2': '#1d2229',
  line: '#2b3038',
  'line-soft': '#22262d',
  ink: '#f1f0ec',
  'ink-2': '#a7abb3',
  'ink-3': '#6d727b',
  accent: '#e0b34e',
  'accent-fill': '#e0b34e',
  'accent-fill-2': '#f0c96b',
  'accent-ink': '#141210',
  live: '#e0b34e',
  'live-2': '#f0c96b',
  good: '#79c48a',
  bad: '#e08a72',
  warn: '#e0b34e',
  'warn-ink': '#e0b34e',
  error: '#ef4444',
  grid: 'rgba(241,240,236,.13)',
  'card-shadow': 'none',
  'shadow-pop': '0 8px 28px -12px rgba(0,0,0,.5)',
  'shadow-dock': '0 24px 60px -24px rgba(0,0,0,.5)',
  'shadow-menu': '0 16px 40px -16px rgba(0,0,0,.5)',
  'head-bg': 'color-mix(in srgb, color-mix(in srgb, var(--bob-app) 55%, black) 88%, transparent)',
} as const;

export type BobPaletteToken = keyof typeof DARK;

const LIGHT: Record<BobPaletteToken, string> = {
  page: '#f4f7f9',
  app: '#fbfcfe',
  s1: '#ffffff',
  s2: '#fbfcfe',
  s3: '#f4f7f9',
  panel: '#ffffff',
  'panel-2': '#f4f7f9',
  line: '#d3dfe8',
  'line-soft': '#e2ecf4',
  ink: '#0a3d50',
  'ink-2': '#335f70',
  'ink-3': '#6a8592',
  accent: '#0a3d50',
  'accent-fill': '#efd15a',
  'accent-fill-2': '#f6e08a',
  'accent-ink': '#0a3d50',
  live: '#d27500',
  'live-2': '#d97706',
  good: '#3f9d59',
  bad: '#dc2626',
  warn: '#d27500',
  'warn-ink': '#b45309',
  error: '#da3131',
  grid: 'rgba(10,61,80,.34)',
  'card-shadow': '0 1px 3px rgba(10,34,48,.04), 0 8px 24px -12px rgba(10,34,48,.12)',
  'shadow-pop': '0 1px 2px rgba(10,34,48,.06), 0 10px 24px -12px rgba(10,34,48,.20)',
  'shadow-dock': '0 1px 2px rgba(10,34,48,.04), 0 6px 16px -12px rgba(10,34,48,.14)',
  'shadow-menu': '0 1px 2px rgba(10,34,48,.06), 0 16px 36px -16px rgba(10,34,48,.24)',
  'head-bg': 'rgba(255,255,255,.86)',
};

export const BOB_PALETTE: Record<BobMode, Record<BobPaletteToken, string>> = { dark: DARK, light: LIGHT };

export const BOB_SANS = "'Bob Instrument Sans', 'Instrument Sans', system-ui, -apple-system, 'Segoe UI', sans-serif";
export const BOB_MONO = "'Bob JetBrains Mono', 'JetBrains Mono', ui-monospace, 'SF Mono', Menlo, monospace";

/** The `--bob-*` custom properties for one mode; BobScope and any standalone Bob surface spread this. */
export function bobScopeVars(mode: BobMode): Record<string, string> {
  const vars: Record<string, string> = { '--bob-sans': BOB_SANS, '--bob-mono': BOB_MONO };
  for (const [name, value] of Object.entries(BOB_PALETTE[mode])) vars[`--bob-${name}`] = value;
  return vars;
}

const v = (name: BobPaletteToken) => `var(--bob-${name})`;
const sans = 'var(--bob-sans)';
const mono = 'var(--bob-mono)';

export const BOB_RADIUS = {
  sm: '0.375rem',
  md: '0.5rem',
  lg: '0.75rem',
  xl: '1rem',
  button: '0.625rem',
  pill: '999px',
} as const;

export const BOB_WIDTH = {
  stage: '75rem',
  start: '42rem',
  report: 'min(60rem, calc(100% - 3rem))',
  prose: '44rem',
  notice: '40rem',
  noticeCopy: '34.5rem',
  page: '70rem',
  menu: '17.5rem',
} as const;

export const BOB_GAP = {
  sectionGap: 9,
  cardY: 2,
  cardX: 2.5,
  cardStack: 1.5,
  grid: 2,
} as const;

export const BOB_TYPE = {
  display: {
    fontFamily: sans,
    fontSize: 'clamp(2.75rem, 8vw, 4.625rem)',
    fontWeight: 700,
    lineHeight: 0.92,
    letterSpacing: '-0.04em',
  },
  displayReading: {
    fontFamily: sans,
    fontSize: 'clamp(2.75rem, 7vw, 4.375rem)',
    fontWeight: 700,
    lineHeight: 0.92,
    letterSpacing: '-0.04em',
  },
  pageTitle: {
    fontFamily: sans,
    fontSize: 'clamp(1.875rem, 5vw, 2.5rem)',
    fontWeight: 700,
    lineHeight: 1.1,
    letterSpacing: '-0.01em',
  },
  reportTitle: { fontFamily: sans, fontSize: '2rem', fontWeight: 700, lineHeight: 1.2 },
  noticeTitle: { fontFamily: sans, fontSize: '1.5rem', fontWeight: 700, lineHeight: 1.2, letterSpacing: '-0.01em' },
  lede: {
    fontFamily: sans,
    fontSize: 'clamp(1.25rem, 3.2vw, 1.4375rem)',
    fontStyle: 'italic',
    color: v('ink-2'),
  },
  sectionHead: { fontFamily: sans, fontSize: '1.25rem', fontWeight: 600, lineHeight: 1.25 },
  siteName: { fontFamily: sans, fontSize: '1.25rem', fontWeight: 500 },
  cardTitle: { fontFamily: sans, fontSize: '1.0625rem', fontWeight: 600 },
  bodyLg: { fontFamily: sans, fontSize: '1rem', fontWeight: 400, lineHeight: 1.5 },
  body: { fontFamily: sans, fontSize: '0.875rem', fontWeight: 400, lineHeight: 1.55 },
  small: { fontFamily: sans, fontSize: '0.8125rem', fontWeight: 400, lineHeight: 1.4 },
  caption: { fontFamily: sans, fontSize: '0.8rem', lineHeight: 1.4, color: v('ink-2') },
  label: {
    fontFamily: mono,
    fontSize: '0.75rem',
    fontWeight: 500,
    letterSpacing: '0.1em',
    textTransform: 'uppercase',
    color: v('ink-3'),
  },
  tag: {
    fontFamily: mono,
    fontSize: '0.72rem',
    fontWeight: 600,
    letterSpacing: '0.04em',
    textTransform: 'uppercase',
  },
  stat: { fontFamily: mono, fontSize: '1.75rem', fontWeight: 700, fontVariantNumeric: 'tabular-nums' },
} as const;

const toneColor: Record<BobTone, string> = {
  good: v('good'),
  bad: v('bad'),
  warn: v('warn'),
  quiet: v('ink-3'),
};

const toneBorder = (color: string) => `color-mix(in srgb, ${color} 45%, transparent)`;
const toneFill = (color: string) => `color-mix(in srgb, ${color} 14%, transparent)`;

export const bobFocusRingSx = {
  outline: `2px solid ${v('accent')}`,
  outlineOffset: '3px',
} satisfies SxProps;

const buttonBase = {
  minHeight: '2.125rem',
  px: 2,
  borderRadius: BOB_RADIUS.button,
  fontFamily: sans,
  fontSize: '1rem',
} as const;

const primaryGradient = `linear-gradient(180deg, ${v('accent-fill-2')}, ${v('accent-fill')})`;

export const bobPrimaryButtonSx = {
  ...buttonBase,
  fontWeight: 600,
  color: v('accent-ink'),
  background: primaryGradient,
  '&:hover': { background: primaryGradient, filter: 'brightness(1.05)' },
  '&:focus-visible': { outline: `2px solid ${v('accent')}`, outlineOffset: '2px' },
} satisfies SxProps;

export const bobSecondaryButtonSx = {
  ...buttonBase,
  fontWeight: 500,
  bgcolor: v('panel'),
  boxShadow: `inset 0 0 0 1px ${v('line')}`,
  color: v('ink-2'),
  '&:hover': { bgcolor: v('panel-2'), color: v('ink'), boxShadow: `inset 0 0 0 1px ${v('ink-3')}` },
  '&:focus-visible': { outline: `2px solid ${v('accent')}`, outlineOffset: '2px' },
} satisfies SxProps;

export const bobIconButtonSx = {
  ...bobSecondaryButtonSx,
  width: '2rem',
  height: '2rem',
  minHeight: '2rem',
  p: 0,
  '& svg': { fontSize: '1.125rem' },
} satisfies SxProps;

export const bobDangerButtonSx = {
  ...buttonBase,
  fontWeight: 600,
  bgcolor: v('error'),
  color: '#fff',
  '&:hover': { bgcolor: v('error'), filter: 'brightness(1.08)' },
  '&:focus-visible': { outline: `2px solid ${v('error')}`, outlineOffset: '2px' },
} satisfies SxProps;

const dockRing = `color-mix(in srgb, ${v('ink-3')} 50%, ${v('line')})`;

export const bobDockSx = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: 1.5,
  bgcolor: v('panel'),
  border: `1px solid ${v('line')}`,
  borderRadius: BOB_RADIUS.xl,
  p: '0.25rem 0.25rem 0.25rem 1rem',
  boxShadow: v('shadow-dock'),
  '&:focus-within': { borderColor: dockRing },
  '&[data-invalid="true"]': { borderColor: v('error') },
} satisfies SxProps;

export const bobDockInputSx = {
  flex: 1,
  minWidth: '12rem',
  bgcolor: 'transparent',
  fontFamily: mono,
  fontSize: '0.9375rem',
  color: v('ink'),
  '--Input-focusedHighlight': 'transparent',
  '--Input-focusedThickness': '0px',
  boxShadow: 'none',
  '&:hover': { bgcolor: 'transparent' },
  '&:focus-within': { bgcolor: 'transparent' },
} satisfies SxProps;

export const bobCardSx = {
  border: `1px solid ${v('line')}`,
  bgcolor: v('panel'),
  borderRadius: BOB_RADIUS.lg,
  boxShadow: v('card-shadow'),
  py: BOB_GAP.cardY,
  px: BOB_GAP.cardX,
} satisfies SxProps;

export const bobPageCardSx = {
  display: 'flex',
  flexDirection: 'column',
  border: `1px solid ${v('line')}`,
  bgcolor: v('panel'),
  borderRadius: BOB_RADIUS.xl,
  p: 2.5,
  gap: 2,
} satisfies SxProps;

export const bobCardGridSx = (min: string) =>
  ({
    display: 'grid',
    gridTemplateColumns: `repeat(auto-fill, minmax(min(100%, ${min}), 1fr))`,
    gap: BOB_GAP.grid,
  }) satisfies SxProps;

export const bobToneChipSx = (tone: BobTone) =>
  ({
    ...BOB_TYPE.tag,
    py: 0.5,
    px: 1,
    borderRadius: BOB_RADIUS.sm,
    color: v('ink'),
    border: `1px solid ${toneBorder(toneColor[tone])}`,
    bgcolor: toneFill(toneColor[tone]),
  }) satisfies SxProps;

export const bobStatusPillSx = {
  ...BOB_TYPE.small,
  bgcolor: v('panel'),
  border: `1px solid ${v('line')}`,
  borderRadius: BOB_RADIUS.md,
  py: 0.5,
  px: 1,
  color: v('ink-2'),
} satisfies SxProps;

export const bobMenuSx = {
  width: BOB_WIDTH.menu,
  p: 1,
  gap: 0.5,
  bgcolor: v('panel'),
  border: `1px solid ${v('line')}`,
  borderRadius: BOB_RADIUS.lg,
  boxShadow: v('shadow-menu'),
} satisfies SxProps;

export const bobMenuItemSx = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'flex-start',
  py: 1,
  px: 1.25,
  borderRadius: BOB_RADIUS.md,
  color: v('ink'),
  '&:hover, &:focus-visible, &.Mui-focusVisible': { bgcolor: v('panel-2') },
  '& .bob-menu-title': { fontFamily: sans, fontSize: '0.875rem', fontWeight: 500 },
  '& .bob-menu-desc': { ...BOB_TYPE.small, color: v('ink-2') },
} satisfies SxProps;

export const bobUnderlineTabsSx = {
  gap: 2.5,
  p: 0,
  bgcolor: 'transparent',
  boxShadow: 'none',
  '& .MuiTab-root': {
    flex: 'none',
    bgcolor: 'transparent',
    borderRadius: 0,
    px: 0,
    py: 1,
    fontFamily: sans,
    fontSize: '0.875rem',
    fontWeight: 600,
    color: v('ink-2'),
    borderBottom: '2px solid transparent',
    '&:hover': { bgcolor: 'transparent', color: v('ink') },
    '&[aria-selected="true"]': { bgcolor: 'transparent', color: v('accent'), borderBottomColor: v('accent') },
    '&:focus:not(:focus-visible)': { outline: 'none', boxShadow: 'none' },
    '&:focus-visible, &.Mui-focusVisible': { outline: `2px solid ${v('accent')}`, outlineOffset: '2px' },
  },
  '& .bob-tab-count': {
    ml: 0.75,
    py: '0.125rem',
    px: 1,
    borderRadius: BOB_RADIUS.pill,
    fontSize: '0.75rem',
    fontWeight: 500,
    fontVariantNumeric: 'tabular-nums',
    bgcolor: v('panel'),
    border: `1px solid ${v('line')}`,
  },
} satisfies SxProps;

export const bobProgressSx = {
  '--LinearProgress-thickness': '5px',
  '--LinearProgress-radius': '999px',
  maxWidth: '20rem',
  color: v('live'),
  bgcolor: `color-mix(in srgb, ${v('ink')} 12%, transparent)`,
  '&::before': { background: `linear-gradient(90deg, ${v('live-2')}, ${v('live')})` },
} satisfies SxProps;
