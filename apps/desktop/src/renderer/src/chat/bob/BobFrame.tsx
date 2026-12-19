import type { ReactNode, Ref } from 'react';
import Box from '@mui/joy/Box';
import CircularProgress from '@mui/joy/CircularProgress';
import GlobalStyles from '@mui/joy/GlobalStyles';
import { useTheme } from '@mui/joy/styles';
import { keyframes } from '@mui/system';
import instrumentSans400 from './fonts/instrument-sans-latin-400-normal.woff2';
import instrumentSans400Italic from './fonts/instrument-sans-latin-400-italic.woff2';
import instrumentSans500 from './fonts/instrument-sans-latin-500-normal.woff2';
import instrumentSans600 from './fonts/instrument-sans-latin-600-normal.woff2';
import instrumentSans700 from './fonts/instrument-sans-latin-700-normal.woff2';
import jetbrainsMono400 from './fonts/jetbrains-mono-latin-400-normal.woff2';
import jetbrainsMono500 from './fonts/jetbrains-mono-latin-500-normal.woff2';
import jetbrainsMono600 from './fonts/jetbrains-mono-latin-600-normal.woff2';
import jetbrainsMono700 from './fonts/jetbrains-mono-latin-700-normal.woff2';
import { markShapes } from './bobMarkGeometry';
import { BOB_RADIUS, BOB_TYPE, BOB_WIDTH, bobCardSx, bobScopeVars, type BobMode } from './bobStyles';

const face = (family: string, weight: number, url: string, style = 'normal') => ({
  '@font-face': {
    fontFamily: family,
    fontStyle: style,
    fontWeight: weight,
    fontDisplay: 'swap',
    src: `url(${url}) format('woff2')`,
  },
});

const FONT_FACES = [
  face('Bob Instrument Sans', 400, instrumentSans400),
  face('Bob Instrument Sans', 400, instrumentSans400Italic, 'italic'),
  face('Bob Instrument Sans', 500, instrumentSans500),
  face('Bob Instrument Sans', 600, instrumentSans600),
  face('Bob Instrument Sans', 700, instrumentSans700),
  face('Bob JetBrains Mono', 400, jetbrainsMono400),
  face('Bob JetBrains Mono', 500, jetbrainsMono500),
  face('Bob JetBrains Mono', 600, jetbrainsMono600),
  face('Bob JetBrains Mono', 700, jetbrainsMono700),
];

const enter = keyframes`
  from { opacity: 0; transform: translateY(1.125rem); }
  to { opacity: 1; transform: translateY(0); }
`;

/** Root of every Bob surface: writes the `--bob-*` tokens for the current Joy mode. */
export function BobScope({ children, testId }: { children: ReactNode; testId?: string }) {
  const mode: BobMode = useTheme().palette.mode === 'light' ? 'light' : 'dark';
  return (
    <Box
      data-testid={testId}
      data-bob-mode={mode}
      sx={{
        ...bobScopeVars(mode),
        display: 'flex',
        flexDirection: 'column',
        flex: 1,
        minHeight: 0,
        color: 'var(--bob-ink)',
        fontFamily: 'var(--bob-sans)',
        bgcolor: 'var(--bob-app)',
      }}
    >
      <GlobalStyles styles={FONT_FACES} />
      {children}
    </Box>
  );
}

export function BobMark({ size = '1.5rem' }: { size?: string }) {
  const s = markShapes(96);
  const sq = s.square;
  return (
    <Box
      component="svg"
      viewBox={`0 0 ${s.viewBox} ${s.viewBox}`}
      aria-hidden
      focusable="false"
      sx={{ width: size, height: size, flex: 'none', display: 'inline-block', verticalAlign: 'middle' }}
    >
      <rect width={s.viewBox} height={s.viewBox} rx={s.tile.radius} fill="var(--bob-ink)" />
      <circle cx={s.round.cx} cy={s.round.cy} r={s.round.r} fill="var(--bob-app)" />
      <rect x={sq.x} y={sq.y} width={sq.size} height={sq.size} rx={sq.radius || undefined} fill="var(--bob-app)" />
    </Box>
  );
}

export function BobStage({ children, centered }: { children: ReactNode; centered?: boolean }) {
  return (
    <Box
      sx={{
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: centered ? 'center' : 'flex-start',
        flex: 1,
        minHeight: '100%',
        px: 3,
        py: 5,
        overflow: 'hidden',
        background: 'radial-gradient(130% 120% at 78% 42%, var(--bob-s1) 0%, var(--bob-s2) 55%, var(--bob-s3) 100%)',
        '&::before': {
          content: '""',
          position: 'absolute',
          inset: 0,
          pointerEvents: 'none',
          backgroundImage: 'radial-gradient(var(--bob-grid) 1px, transparent 1px)',
          backgroundSize: '1.875rem 1.875rem',
          maskImage: 'radial-gradient(closest-side, black, transparent)',
          WebkitMaskImage: 'radial-gradient(closest-side, black, transparent)',
        },
      }}
    >
      <Box
        sx={{
          position: 'relative',
          width: '100%',
          maxWidth: BOB_WIDTH.stage,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          animation: `${enter} 0.7s cubic-bezier(.22,.61,.36,1) both`,
          '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
        }}
      >
        {children}
      </Box>
    </Box>
  );
}

export function BobPageHeader({
  title,
  start,
  end,
  endRef,
}: {
  title?: ReactNode;
  start?: ReactNode;
  end?: ReactNode;
  endRef?: Ref<HTMLDivElement>;
}) {
  return (
    <Box
      component="header"
      sx={{
        m: { xs: 0, sm: '0.5rem' },
        display: 'grid',
        gridTemplateColumns: '1fr minmax(0, max-content) 1fr',
        alignItems: 'center',
        gap: 2,
        minHeight: '3.6875rem',
        px: 2,
        flex: 'none',
        background: 'var(--bob-head-bg)',
        backdropFilter: 'blur(12px)',
        borderBottom: '1px solid var(--bob-line-soft)',
        borderRadius: { xs: 0, sm: BOB_RADIUS.lg },
        border: { sm: '1px solid var(--bob-line-soft)' },
        boxShadow: { xs: 'none', sm: 'var(--bob-shadow-pop)' },
      }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, minWidth: 0 }}>
        <BobMark />
        {start}
      </Box>
      <Box
        sx={{
          fontSize: '1rem',
          fontWeight: 500,
          lineHeight: 1.3,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
          textAlign: 'center',
        }}
      >
        {title}
      </Box>
      <Box ref={endRef} sx={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 1.5 }}>
        {end}
      </Box>
    </Box>
  );
}

export function BobSection({
  title,
  note,
  testId,
  children,
}: {
  title: ReactNode;
  note?: ReactNode;
  testId?: string;
  children?: ReactNode;
}) {
  return (
    <Box component="section" data-testid={testId} sx={{ mt: 9, mb: 2, '&:first-of-type': { mt: 0 } }}>
      <Box component="h2" sx={{ ...BOB_TYPE.sectionHead, m: 0 }}>
        {title}
      </Box>
      {note ? (
        <Box sx={{ ...BOB_TYPE.bodyLg, color: 'var(--bob-ink-2)', maxWidth: BOB_WIDTH.prose, mt: 1 }}>{note}</Box>
      ) : null}
      {children}
    </Box>
  );
}

export function BobCard({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <Box data-testid={testId} sx={bobCardSx}>
      {children}
    </Box>
  );
}

export function BobCenteredState({
  title,
  body,
  actions,
  testId,
}: {
  title: ReactNode;
  body?: ReactNode;
  actions?: ReactNode;
  testId: string;
}) {
  return (
    <Box
      data-testid={testId}
      sx={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        textAlign: 'center',
        gap: 3.5,
        width: '100%',
        maxWidth: BOB_WIDTH.notice,
        mx: 'auto',
      }}
    >
      <Box component="h2" sx={{ ...BOB_TYPE.noticeTitle, m: 0 }}>
        {title}
      </Box>
      {body ? (
        <Box sx={{ ...BOB_TYPE.body, color: 'var(--bob-ink-2)', maxWidth: BOB_WIDTH.noticeCopy, textWrap: 'balance' }}>
          {body}
        </Box>
      ) : null}
      {actions ? (
        <Box sx={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 1.5 }}>{actions}</Box>
      ) : null}
    </Box>
  );
}

export function BobLoading({ label, testId }: { label: string; testId: string }) {
  return (
    <Box
      role="status"
      data-testid={testId}
      sx={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 1.5,
        py: 6,
        width: '100%',
      }}
    >
      <CircularProgress size="sm" sx={{ '--CircularProgress-progressColor': 'var(--bob-live)' }} />
      <Box sx={{ ...BOB_TYPE.body, color: 'var(--bob-ink-2)' }}>{label}</Box>
    </Box>
  );
}
