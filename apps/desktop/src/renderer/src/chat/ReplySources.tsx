import { useContext, type MouseEvent } from 'react';
import Box from '@mui/joy/Box';
import Link from '@mui/joy/Link';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import { findCitationMarkers } from '@bike4mind/common';
import type { TurnSource } from '@shared/webSearch';
import { CODE_SPAN } from '@shared/webCitations';
import { CitationChip, sourceTitle } from './CitationChip';
import { routePrLink } from './prLinks';
import { WebLinkContext } from './WebResults';

/** The sources a reply's text cites, in number order. Markers in code do not count. */
export function citedSources(text: string, sources: readonly TurnSource[]): TurnSource[] {
  if (sources.length === 0) return [];
  const cited = new Set<number>();
  for (const prose of text.split(CODE_SPAN)) {
    for (const marker of findCitationMarkers(prose)) {
      for (const number of marker.numbers) cited.add(number.value);
    }
  }
  return sources.filter(source => cited.has(source.n));
}

/** `text` with a trailing Sources block when it cites anything. */
export function withSourcesBlock(text: string, sources: readonly TurnSource[]): string {
  const cited = citedSources(text, sources);
  if (cited.length === 0) return text;
  return `${text}\n\nSources:\n${cited.map(source => `[${source.n}] ${source.title} - ${source.url}`).join('\n')}`;
}

function SourceRow({ source }: { source: TurnSource }) {
  const opener = useContext(WebLinkContext);
  const open = (event: MouseEvent) => {
    event.preventDefault();
    routePrLink(source.url, event, opener);
  };
  return (
    <Stack direction="row" spacing={0.75} alignItems="baseline" sx={{ minWidth: 0 }}>
      <CitationChip source={source} />
      <Link
        href={source.url}
        onClick={open}
        title={sourceTitle(source)}
        level="body-sm"
        underline="hover"
        sx={{ minWidth: 0, overflowWrap: 'anywhere' }}
        data-testid="reply-source-link"
      >
        {source.title}
      </Link>
      <Typography level="body-xs" textColor="text.tertiary" noWrap sx={{ flex: '0 0 auto' }}>
        {source.host}
      </Typography>
    </Stack>
  );
}

export function ReplySources({ sources }: { sources: readonly TurnSource[] }) {
  if (sources.length === 0) return null;
  return (
    <Box sx={{ mt: 1.5 }} data-testid="reply-sources">
      <Typography level="body-xs" fontWeight={600} textColor="text.tertiary" sx={{ mb: 0.5 }}>
        Sources
      </Typography>
      <Stack spacing={0.5}>
        {sources.map(source => (
          <SourceRow key={source.n} source={source} />
        ))}
      </Stack>
    </Box>
  );
}
