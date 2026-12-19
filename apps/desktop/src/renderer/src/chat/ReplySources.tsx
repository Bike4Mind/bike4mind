import { useContext, type MouseEvent } from 'react';
import Box from '@mui/joy/Box';
import Link from '@mui/joy/Link';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { TurnSource } from '@shared/webSearch';
import { CitationChip, sourceTitle } from './CitationChip';
import { routePrLink } from './prLinks';
import { WebLinkContext } from './WebResults';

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
