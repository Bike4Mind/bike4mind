import React, { useMemo, useState } from 'react';
import { Link as RouterLink } from '@tanstack/react-router';
import {
  Alert,
  Box,
  Button,
  IconButton,
  Input,
  Link,
  Option,
  Select,
  Sheet,
  Stack,
  ToggleButtonGroup,
  Tooltip,
  Typography,
} from '@mui/joy';
import SearchIcon from '@mui/icons-material/Search';
import ViewListIcon from '@mui/icons-material/ViewList';
import GridViewIcon from '@mui/icons-material/GridView';
import type { ArtifactAccessLevel, ArtifactListFacets, ArtifactListSortBy } from '@bike4mind/common';
import { useArtifactLibrary } from '@client/app/hooks/data/artifacts';
import { useDebounceValue } from '@client/app/hooks/useDebouncedValue';
import { useArtifactLibraryView, type ArtifactLibraryView } from '@client/app/stores/useArtifactLibraryView';
import { FacetChip, FacetGroup } from '@client/app/components/common/FacetGroup';
import { PUBLISH_ACCESS_META } from '@client/app/components/common/PublishAccessBadge';
import { ArtifactLibraryTable, ArtifactLibraryTableSkeleton } from './ArtifactLibraryTable';
import { ArtifactLibraryGrid, ArtifactLibraryGridSkeleton } from './ArtifactLibraryGrid';
import { useArtifactActions } from './useArtifactActions';

type SortKey = 'updated' | 'newest' | 'title' | 'type';

const SORTS: Record<SortKey, { label: string; sortBy: ArtifactListSortBy; sortOrder: 'asc' | 'desc' }> = {
  updated: { label: 'Last updated', sortBy: 'updatedAt', sortOrder: 'desc' },
  newest: { label: 'Newest', sortBy: 'createdAt', sortOrder: 'desc' },
  title: { label: 'Title A-Z', sortBy: 'title', sortOrder: 'asc' },
  type: { label: 'Type', sortBy: 'type', sortOrder: 'asc' },
};

type StatusFilter = 'all' | 'live' | 'notPublished';

const STATUS_CHIPS: Array<{ value: StatusFilter; label: string; count: (facets: ArtifactListFacets) => number }> = [
  { value: 'all', label: 'All', count: facets => facets.all },
  { value: 'live', label: 'Live', count: facets => facets.live },
  { value: 'notPublished', label: 'Not published', count: facets => facets.notPublished },
];

/** The access chips the spec names. Domain- and project-gated pages still count toward Live. */
const ACCESS_CHIPS: Array<{ value: ArtifactAccessLevel; label: string }> = [
  { value: 'passphrase', label: PUBLISH_ACCESS_META.passphrase.label },
  { value: 'public', label: PUBLISH_ACCESS_META.public.label },
  { value: 'organization', label: PUBLISH_ACCESS_META.organization.label },
  { value: 'private', label: PUBLISH_ACCESS_META.private.label },
];

/** "Diagram" is mermaid, "Chart" is recharts and "Code" is code plus python. */
const TYPE_CHIPS: Array<{ value: string; label: string; types: string[] }> = [
  { value: 'html', label: 'HTML', types: ['html'] },
  { value: 'react', label: 'React', types: ['react'] },
  { value: 'diagram', label: 'Diagram', types: ['mermaid'] },
  { value: 'chart', label: 'Chart', types: ['recharts'] },
  { value: 'code', label: 'Code', types: ['code', 'python'] },
];

const toggle = <T,>(values: T[], value: T): T[] =>
  values.includes(value) ? values.filter(existing => existing !== value) : [...values, value];

const withCount = (label: string, count: number | undefined) => (count === undefined ? label : `${label} ${count}`);

/** The signed-in user's artifacts: search, filter, sort, list or grid, and every action on each one. */
export const ArtifactLibrary: React.FC = () => {
  const { value: search, debouncedValue: debouncedSearch, setValue: setSearch } = useDebounceValue('', 300);
  const [sortKey, setSortKey] = useState<SortKey>('updated');
  const [status, setStatus] = useState<StatusFilter>('all');
  const [access, setAccess] = useState<ArtifactAccessLevel[]>([]);
  const [typeChips, setTypeChips] = useState<string[]>([]);
  const view = useArtifactLibraryView(state => state.view);
  const setView = useArtifactLibraryView(state => state.setView);
  const actions = useArtifactActions();

  const query = debouncedSearch.trim();
  const { sortBy, sortOrder } = SORTS[sortKey];
  const types = TYPE_CHIPS.filter(chip => typeChips.includes(chip.value)).flatMap(chip => chip.types);
  const {
    data,
    error,
    isPending,
    isPlaceholderData,
    isFetchingNextPage,
    hasNextPage,
    fetchNextPage,
    refetch,
    isRefetching,
  } = useArtifactLibrary({
    search: query,
    sortBy,
    sortOrder,
    liveStatus: status === 'all' ? undefined : status,
    access,
    type: types,
    facets: true,
  });

  // Offset paging over an updatedAt sort can return a row twice if it is edited between page loads.
  const artifacts = useMemo(() => {
    const seen = new Set<string>();
    return (data?.pages.flatMap(page => page.artifacts) ?? []).filter(artifact => {
      if (seen.has(artifact.id)) return false;
      seen.add(artifact.id);
      return true;
    });
  }, [data]);
  const facets = data?.pages[0]?.facets;
  const total = data?.pages[0]?.pagination.total ?? 0;
  const isFiltering = Boolean(query) || status !== 'all' || access.length > 0 || typeChips.length > 0;

  // Access narrows live pages only, so leaving Live for All or Not published drops it.
  const selectStatus = (next: StatusFilter) => {
    setStatus(next);
    if (next !== 'live') setAccess([]);
  };

  const clearFilters = () => {
    setSearch('');
    setStatus('all');
    setAccess([]);
    setTypeChips([]);
  };

  const renderBody = () => {
    if (isPending) return view === 'grid' ? <ArtifactLibraryGridSkeleton /> : <ArtifactLibraryTableSkeleton />;
    if (error) {
      return (
        <Alert
          color="danger"
          data-testid="artifact-library-error"
          endDecorator={
            <Button
              size="sm"
              variant="soft"
              color="danger"
              loading={isRefetching}
              onClick={() => void refetch()}
              data-testid="artifact-library-retry-btn"
            >
              Retry
            </Button>
          }
        >
          Could not load your artifacts.
        </Alert>
      );
    }
    if (artifacts.length === 0) {
      return isFiltering ? <NoMatches query={query} onClear={clearFilters} /> : <NoArtifacts />;
    }
    return view === 'grid' ? (
      <ArtifactLibraryGrid artifacts={artifacts} actions={actions} />
    ) : (
      <ArtifactLibraryTable artifacts={artifacts} actions={actions} />
    );
  };

  return (
    <Stack spacing={2} data-testid="artifact-library" sx={{ minWidth: 0 }}>
      <Box
        sx={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 1,
        }}
      >
        <Input
          placeholder="Search titles and descriptions"
          startDecorator={<SearchIcon />}
          value={search}
          onChange={event => setSearch(event.target.value)}
          sx={{ flex: '1 1 260px', maxWidth: { sm: 420 }, minWidth: 0 }}
          slotProps={{ input: { 'data-testid': 'artifact-library-search-input', 'aria-label': 'Search artifacts' } }}
        />
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            gap: 1,
            ml: { sm: 'auto' },
            flex: { xs: '1 1 100%', sm: 'none' },
          }}
        >
          <Select
            size="md"
            value={sortKey}
            onChange={(_event, value) => value && setSortKey(value)}
            aria-label="Sort"
            sx={{ minWidth: 150, flex: { xs: 1, sm: 'none' } }}
            slotProps={{ button: { 'data-testid': 'artifact-library-sort-select' } as Record<string, unknown> }}
          >
            {(Object.keys(SORTS) as SortKey[]).map(key => (
              <Option key={key} value={key}>
                {SORTS[key].label}
              </Option>
            ))}
          </Select>
          <ToggleButtonGroup
            value={view}
            onChange={(_event, value: ArtifactLibraryView | null) => value && setView(value)}
            aria-label="View"
            data-testid="artifact-library-view-toggle"
          >
            <Tooltip title="List" size="sm">
              <IconButton value="list" aria-label="List">
                <ViewListIcon />
              </IconButton>
            </Tooltip>
            <Tooltip title="Grid" size="sm">
              <IconButton value="grid" aria-label="Grid">
                <GridViewIcon />
              </IconButton>
            </Tooltip>
          </ToggleButtonGroup>
        </Box>
      </Box>

      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          columnGap: 2,
          rowGap: 0.75,
          flexWrap: { xs: 'nowrap', sm: 'wrap' },
          overflowX: { xs: 'auto', sm: 'visible' },
          pb: { xs: 0.5, sm: 0 },
          minWidth: 0,
        }}
        data-testid="artifact-library-filters"
      >
        <FacetGroup label="Status" wrap={false} data-testid="artifact-library-facet-group-status">
          {STATUS_CHIPS.map(chip => (
            <FacetChip
              key={chip.value}
              selected={status === chip.value}
              onToggle={() => selectStatus(chip.value)}
              data-testid={`artifact-filter-status-${chip.value}`}
            >
              {withCount(chip.label, facets ? chip.count(facets) : undefined)}
            </FacetChip>
          ))}
        </FacetGroup>
        {facets && facets.live > 0 && (
          <FacetGroup label="Access" wrap={false} data-testid="artifact-library-facet-group-access">
            {ACCESS_CHIPS.map(chip => {
              const { Icon } = PUBLISH_ACCESS_META[chip.value];
              return (
                <FacetChip
                  key={chip.value}
                  selected={access.includes(chip.value)}
                  onToggle={() => setAccess(current => toggle(current, chip.value))}
                  startDecorator={<Icon sx={{ fontSize: 13 }} />}
                  data-testid={`artifact-filter-access-${chip.value}`}
                >
                  {withCount(chip.label, facets.byAccess[chip.value])}
                </FacetChip>
              );
            })}
          </FacetGroup>
        )}
        <FacetGroup label="Type" wrap={false} data-testid="artifact-library-facet-group-type">
          {TYPE_CHIPS.map(chip => (
            <FacetChip
              key={chip.value}
              selected={typeChips.includes(chip.value)}
              onToggle={() => setTypeChips(current => toggle(current, chip.value))}
              data-testid={`artifact-filter-type-${chip.value}`}
            >
              {chip.label}
            </FacetChip>
          ))}
        </FacetGroup>
      </Box>

      {/* Stale rows stay on screen, dimmed and inert, while a filter or sort change loads. */}
      <Box
        sx={{
          opacity: isPlaceholderData ? 0.6 : 1,
          pointerEvents: isPlaceholderData ? 'none' : undefined,
          minWidth: 0,
        }}
        aria-busy={isPlaceholderData}
      >
        {renderBody()}
      </Box>

      {!isPending && !error && artifacts.length > 0 && (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap' }}>
          <Typography level="body-sm" textColor="text.tertiary" data-testid="artifact-library-count">
            Showing {artifacts.length} of {Math.max(total, artifacts.length)}
          </Typography>
          {hasNextPage && (
            <Button
              variant="outlined"
              color="neutral"
              size="sm"
              loading={isFetchingNextPage}
              onClick={() => fetchNextPage()}
              data-testid="artifact-library-load-more-btn"
            >
              Load more
            </Button>
          )}
        </Box>
      )}

      {actions.dialogs}
    </Stack>
  );
};

function EmptyState({ testId, children }: { testId: string; children: React.ReactNode }) {
  return (
    <Sheet
      variant="outlined"
      data-testid={testId}
      sx={{
        borderRadius: 'md',
        borderStyle: 'dashed',
        py: 6,
        px: 3,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        textAlign: 'center',
        gap: 1,
      }}
    >
      {children}
    </Sheet>
  );
}

function NoArtifacts() {
  return (
    <EmptyState testId="artifact-library-empty">
      <Typography level="title-md">No artifacts yet</Typography>
      <Typography level="body-sm" textColor="text.tertiary" sx={{ maxWidth: 460 }}>
        Ask any model to &quot;make an HTML page&quot;, a diagram or a chart in a chat, and it lands here. You can
        publish any artifact as a live link.
      </Typography>
      <Button component={RouterLink} to="/new" sx={{ mt: 1 }} data-testid="artifact-library-new-chat-btn">
        New chat
      </Button>
    </EmptyState>
  );
}

function NoMatches({ query, onClear }: { query: string; onClear: () => void }) {
  return (
    <EmptyState testId="artifact-library-no-matches">
      <Typography level="title-md">
        {query ? `No artifacts match "${query}"` : 'No artifacts match these filters'}
      </Typography>
      <Typography level="body-sm" textColor="text.tertiary">
        Try another search or{' '}
        <Link component="button" onClick={onClear} data-testid="artifact-library-clear-filters">
          clear filters
        </Link>
        .
      </Typography>
    </EmptyState>
  );
}

export default ArtifactLibrary;
