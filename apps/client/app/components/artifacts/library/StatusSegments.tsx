import React from 'react';
import { Box, Button } from '@mui/joy';
import type { ArtifactListFacets } from '@bike4mind/common';
import { LiveDot } from './ArtifactStatusBadge';
import type { ArtifactLibraryStatus } from './artifactLibrarySearch';

const SEGMENTS: Array<{
  value: ArtifactLibraryStatus;
  label: string;
  count?: (facets: ArtifactListFacets) => number;
}> = [
  { value: 'live', label: 'Live', count: facets => facets.live },
  { value: 'all', label: 'All', count: facets => facets.all },
  { value: 'notPublished', label: 'Not published', count: facets => facets.notPublished },
  { value: 'organization', label: 'Organization' },
];

export type StatusSegmentsProps = {
  value: ArtifactLibraryStatus;
  onChange: (next: ArtifactLibraryStatus) => void;
  /** Counts appear once the first page's facets arrive. */
  facets: ArtifactListFacets | undefined;
  /** Adds the Organization segment, for people who can share with or open something in one. */
  showOrganization?: boolean;
};

/** The status filter as one segmented control: `Live N | All N | Not published N | Organization`. */
export function StatusSegments({ value, onChange, facets, showOrganization = false }: StatusSegmentsProps) {
  return (
    <Box
      role="group"
      aria-label="Status"
      data-testid="artifact-library-status-segments"
      sx={{
        display: 'inline-flex',
        flex: 'none',
        p: '3px',
        gap: '2px',
        borderRadius: 'md',
        bgcolor: 'background.level1',
        border: '1px solid',
        borderColor: 'divider',
      }}
    >
      {SEGMENTS.filter(({ value: segment }) => segment !== 'organization' || showOrganization).map(segment => {
        const selected = value === segment.value;
        return (
          <Button
            key={segment.value}
            size="sm"
            variant={selected ? 'outlined' : 'plain'}
            color="neutral"
            aria-pressed={selected}
            onClick={() => onChange(segment.value)}
            startDecorator={segment.value === 'live' ? <LiveDot /> : undefined}
            data-testid={`artifact-filter-status-${segment.value}`}
            sx={{
              minHeight: 28,
              px: 1.25,
              gap: 0.25,
              fontWeight: selected ? 'lg' : 'md',
              color: selected ? 'text.primary' : 'text.secondary',
              ...(selected ? { bgcolor: 'background.surface', boxShadow: 'xs' } : {}),
              '&:hover': selected ? { bgcolor: 'background.surface' } : undefined,
            }}
          >
            {segment.label}
            {facets && segment.count && (
              <>
                {' '}
                <Box component="span" sx={{ ml: 0.5, color: 'text.tertiary', fontWeight: 'md' }}>
                  {segment.count(facets).toLocaleString()}
                </Box>
              </>
            )}
          </Button>
        );
      })}
    </Box>
  );
}

export default StatusSegments;
