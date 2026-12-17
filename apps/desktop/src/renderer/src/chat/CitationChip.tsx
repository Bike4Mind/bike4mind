import { createContext, useContext, type MouseEvent, type ReactNode } from 'react';
import Box from '@mui/joy/Box';
import type { TurnSource } from '@shared/webSearch';
import { SYSTEM_BROWSER_HINT, routePrLink } from './prLinks';
import { WebLinkContext } from './WebResults';

/** The numbered sources of the turn being drawn; empty outside a turn, so nothing resolves. */
export const TurnSourcesContext = createContext<readonly TurnSource[]>([]);

export const CITATION_CHIP_ATTRIBUTE = 'data-citation-chip';

export function sourceTitle(source: TurnSource): string {
  return `${source.title}\n${source.host}\n${SYSTEM_BROWSER_HINT}`;
}

const chipSx = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  minWidth: 16,
  height: 16,
  px: '4px',
  mx: '1px 0',
  ml: '2px',
  borderRadius: 'sm',
  bgcolor: 'background.level2',
  color: 'text.secondary',
  fontSize: 11,
  fontWeight: 600,
  lineHeight: 1,
  verticalAlign: 'baseline',
  position: 'relative',
  top: '-0.1em',
  whiteSpace: 'nowrap',
  textDecoration: 'none',
  cursor: 'pointer',
  '&:hover': { bgcolor: 'primary.softBg', color: 'primary.plainColor' },
} as const;

export function CitationChip({ source }: { source: TurnSource }) {
  const opener = useContext(WebLinkContext);
  const open = (event: MouseEvent) => {
    event.preventDefault();
    routePrLink(source.url, event, opener);
  };
  return (
    <Box
      component="a"
      href={source.url}
      onClick={open}
      title={sourceTitle(source)}
      aria-label={`[${source.n}] ${source.title}`}
      sx={chipSx}
      {...{ [CITATION_CHIP_ATTRIBUTE]: '' }}
      data-testid="reply-citation-chip"
    >
      {source.n}
    </Box>
  );
}

/** A marker's chips, or its literal text when none of its numbers names a source in this turn. */
export function CitationMarker({ numbers, children }: { numbers: string; children: ReactNode }) {
  const sources = useContext(TurnSourcesContext);
  const resolved = numbers
    .split(',')
    .map(n => sources.find(source => source.n === Number(n)))
    .filter((source): source is TurnSource => !!source);
  if (resolved.length === 0) return <>{children}</>;
  return (
    <>
      {resolved.map(source => (
        <CitationChip key={source.n} source={source} />
      ))}
    </>
  );
}
