import Box from '@mui/joy/Box';
import type { ChatArtifactFacets, ChatArtifactLiveStatus } from '@shared/chat';
import { STATUS_FILTERS, StatusDot } from './artifactLive';

export type StatusFilter = 'all' | ChatArtifactLiveStatus;

function statusCount(facets: ChatArtifactFacets, status: StatusFilter): number {
  if (status === 'live') return facets.live;
  if (status === 'notPublished') return facets.notPublished;
  return facets.all;
}

/**
 * Live | All | Not published as one segmented control, each with its count (left off until the
 * facets arrive, never shown as zero). The Live segment carries a small green dot.
 */
export function StatusSegments({
  value,
  facets,
  onChange,
}: {
  value: StatusFilter;
  facets: ChatArtifactFacets | null;
  onChange: (status: StatusFilter) => void;
}) {
  return (
    <Box
      role="group"
      aria-label="Status"
      data-testid="artifacts-place-status-segments"
      sx={{
        display: 'inline-flex',
        flexShrink: 0,
        p: '3px',
        gap: '2px',
        borderRadius: 'md',
        border: '1px solid',
        borderColor: 'divider',
        bgcolor: 'background.level1',
      }}
    >
      {STATUS_FILTERS.map(entry => {
        const selected = value === entry.value;
        const testId = `artifacts-place-status-${entry.value}-btn`;
        return (
          <Box
            key={entry.value}
            component="button"
            type="button"
            aria-pressed={selected}
            onClick={() => onChange(entry.value)}
            data-testid={testId}
            sx={theme => ({
              all: 'unset',
              boxSizing: 'border-box',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 0.75,
              px: 1.25,
              height: 26,
              borderRadius: 'sm',
              cursor: 'pointer',
              whiteSpace: 'nowrap',
              fontSize: 'sm',
              fontWeight: selected ? 'md' : 'sm',
              color: selected ? 'text.primary' : 'text.secondary',
              bgcolor: selected ? 'background.surface' : 'transparent',
              boxShadow: selected ? 'sm' : 'none',
              transition: 'background-color 120ms, color 120ms',
              '&:hover': { color: 'text.primary' },
              [theme.focus.selector]: theme.focus.default,
            })}
          >
            {entry.value === 'live' && <StatusDot access="public" size={6} />}
            {entry.label}
            {facets && (
              <Box component="span" sx={{ color: 'text.tertiary', fontSize: 'xs' }} data-testid={`${testId}-count`}>
                {statusCount(facets, entry.value)}
              </Box>
            )}
          </Box>
        );
      })}
    </Box>
  );
}
