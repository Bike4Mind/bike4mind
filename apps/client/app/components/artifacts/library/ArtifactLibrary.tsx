import React, { useEffect, useMemo, useRef, useState } from 'react';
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
import ChatBubbleOutlineIcon from '@mui/icons-material/ChatBubbleOutline';
import InsertDriveFileOutlinedIcon from '@mui/icons-material/InsertDriveFileOutlined';
import type { ArtifactAccessLevel, ArtifactListFacets } from '@bike4mind/common';
import { useArtifactLibrary } from '@client/app/hooks/data/artifacts';
import { useDebounceValue } from '@client/app/hooks/useDebouncedValue';
import { useArtifactLibraryView, type ArtifactLibraryView } from '@client/app/stores/useArtifactLibraryView';
import { FacetChip, FacetGroup } from '@client/app/components/common/FacetGroup';
import { PUBLISH_ACCESS_META } from '@client/app/components/common/PublishAccessBadge';
import { ArtifactLibraryTable, ArtifactLibraryTableSkeleton } from './ArtifactLibraryTable';
import { ArtifactLibraryGrid, ArtifactLibraryGridSkeleton } from './ArtifactLibraryGrid';
import { useArtifactActions } from './useArtifactActions';
import {
  ARTIFACT_LIBRARY_SORTS,
  ARTIFACT_TYPE_CHIPS,
  DEFAULT_ARTIFACT_LIBRARY_SORT,
  apiTypesFor,
  type ArtifactLibrarySearch,
  type ArtifactLibrarySortKey,
  type ArtifactLibraryStatus,
  type ArtifactTypeChipValue,
} from './artifactLibrarySearch';

const STATUS_CHIPS: Array<{
  value: ArtifactLibraryStatus;
  label: string;
  count: (facets: ArtifactListFacets) => number;
}> = [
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

/** Replies and files are live pages only, so their chips show only where they could match. */
const PAGE_TYPE_ICONS: Partial<Record<ArtifactTypeChipValue, React.ReactNode>> = {
  reply: <ChatBubbleOutlineIcon sx={{ fontSize: 13 }} />,
  file: <InsertDriveFileOutlinedIcon sx={{ fontSize: 13 }} />,
};

const toggle = <T,>(values: readonly T[] | undefined, value: T): T[] =>
  values?.includes(value) ? values.filter(existing => existing !== value) : [...(values ?? []), value];

const withCount = (label: string, count: number | undefined) => (count === undefined ? label : `${label} ${count}`);

export type ArtifactLibraryProps = {
  /** The filters, held in the `/artifacts` URL. */
  search: ArtifactLibrarySearch;
  onSearchChange: (next: ArtifactLibrarySearch) => void;
};

/**
 * Resolves the status filter. An explicit `?show=` (or its alias `?status=`) wins. With none, the list opens on Live and
 * falls back to All once the first page's facets say there is no live page; until then the caller
 * shows the skeleton, so All never flashes before Live.
 */
export function useDefaultStatus(explicit: ArtifactLibraryStatus | undefined, liveFacet: number | undefined) {
  const [fallback, setFallback] = useState<ArtifactLibraryStatus | null>(null);
  useEffect(() => {
    if (explicit === undefined && fallback === null && liveFacet !== undefined) {
      setFallback(liveFacet > 0 ? 'live' : 'all');
    }
  }, [explicit, fallback, liveFacet]);
  return {
    status: explicit ?? fallback ?? 'live',
    resolving: explicit === undefined && fallback === null,
    /** The default landed on All: the empty Live page still on screen is not All's answer. */
    fellBackToAll: explicit === undefined && fallback === 'all',
  };
}

/** The signed-in user's artifacts and live pages: search, filter, sort, list or grid, and every action on each one. */
export const ArtifactLibrary: React.FC<ArtifactLibraryProps> = ({ search: filters, onSearchChange }) => {
  const {
    value: search,
    debouncedValue: debouncedSearch,
    setValue: setSearch,
    setValueImmediately: resetSearch,
  } = useDebounceValue(filters.q ?? '', 300);
  const sortKey: ArtifactLibrarySortKey = filters.sortKey ?? DEFAULT_ARTIFACT_LIBRARY_SORT;
  const access = filters.access ?? [];
  const typeChips = filters.type ?? [];
  const view = useArtifactLibraryView(state => state.view);
  const setView = useArtifactLibraryView(state => state.setView);
  const actions = useArtifactActions();

  const update = (patch: Partial<ArtifactLibrarySearch>) => onSearchChange({ ...filters, ...patch });

  // Two-way sync between the input and the URL's `q`. Each side acts only when its own value
  // changes, so a route change is never mistaken for an edit and written back over itself.
  const query = debouncedSearch.trim();
  const routeQ = filters.q ?? '';
  const seenRouteQ = useRef(routeQ);
  useEffect(() => {
    if (routeQ === seenRouteQ.current) return;
    seenRouteQ.current = routeQ;
    // Our own write echoing back is a no-op; anything else is a navigation, and drops a pending edit.
    if (routeQ !== query) resetSearch(routeQ);
  }, [routeQ, query, resetSearch]);

  // The URL takes the search once it settles; a chip clicked meanwhile keeps it, since the write
  // spreads the current filters.
  const seenQuery = useRef<string | null>(null);
  useEffect(() => {
    if (query === seenQuery.current) return;
    seenQuery.current = query;
    if (routeQ !== query) onSearchChange({ ...filters, q: query || undefined });
  }, [query, routeQ, filters, onSearchChange]);

  const [liveFacet, setLiveFacet] = useState<number | undefined>(undefined);
  const { status, resolving, fellBackToAll } = useDefaultStatus(filters.show, liveFacet);
  const { sortBy, sortOrder } = ARTIFACT_LIBRARY_SORTS[sortKey];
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
    access: status === 'live' ? access : [],
    type: apiTypesFor(typeChips),
    facets: true,
    includePages: true,
  });

  // Offset paging over an updatedAt sort can return a row twice if it is edited between page loads.
  const artifacts = useMemo(() => {
    const seen = new Set<string>();
    return (data?.pages.flatMap(page => page.artifacts) ?? []).filter(artifact => {
      const key = `${artifact.rowKind}:${artifact.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [data]);
  const facets = data?.pages[0]?.facets;
  const total = data?.pages[0]?.pagination.total ?? 0;
  useEffect(() => {
    if (facets) setLiveFacet(facets.live);
  }, [facets]);

  const hasFilters = Boolean(query) || access.length > 0 || typeChips.length > 0;
  const isFiltering = hasFilters || status !== 'all';

  // Access narrows live pages only, so leaving Live for All or Not published drops it.
  const selectStatus = (next: ArtifactLibraryStatus) =>
    update({ show: next, ...(next === 'live' ? {} : { access: undefined }) });

  const clearFilters = () => {
    setSearch('');
    // `q` stays until the cleared input settles, or the search write above would put it back.
    onSearchChange({ show: 'all', sortKey: filters.sortKey, q: filters.q });
  };

  const visibleTypeChips = ARTIFACT_TYPE_CHIPS.filter(
    chip =>
      !(chip.value in PAGE_TYPE_ICONS) ||
      typeChips.includes(chip.value) ||
      (status !== 'notPublished' && (facets?.byType[chip.types[0]] ?? 0) > 0)
  );

  const renderBody = () => {
    const awaitingDefault = (resolving && !(facets && facets.live > 0)) || (fellBackToAll && isPlaceholderData);
    if (isPending || (awaitingDefault && !error)) {
      return view === 'grid' ? <ArtifactLibraryGridSkeleton /> : <ArtifactLibraryTableSkeleton />;
    }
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
      if (status === 'live' && !hasFilters) return <NoLivePages onShowAll={() => selectStatus('all')} />;
      return isFiltering ? <NoMatches query={query} onClear={clearFilters} /> : <NoArtifacts />;
    }
    return view === 'grid' ? (
      <ArtifactLibraryGrid artifacts={artifacts} actions={actions} />
    ) : (
      <ArtifactLibraryTable
        artifacts={artifacts}
        actions={actions}
        groups={status === 'all' && facets ? { live: facets.live, notPublished: facets.notPublished } : undefined}
      />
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
            onChange={(_event, value) => value && update({ sortKey: value })}
            aria-label="Sort"
            sx={{ minWidth: 150, flex: { xs: 1, sm: 'none' } }}
            slotProps={{ button: { 'data-testid': 'artifact-library-sort-select' } as Record<string, unknown> }}
          >
            {(Object.keys(ARTIFACT_LIBRARY_SORTS) as ArtifactLibrarySortKey[]).map(key => (
              <Option key={key} value={key}>
                {ARTIFACT_LIBRARY_SORTS[key].label}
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
        {status === 'live' && facets && facets.live > 0 && (
          <FacetGroup label="Access" wrap={false} data-testid="artifact-library-facet-group-access">
            {ACCESS_CHIPS.map(chip => {
              const { Icon } = PUBLISH_ACCESS_META[chip.value];
              return (
                <FacetChip
                  key={chip.value}
                  selected={access.includes(chip.value)}
                  onToggle={() => update({ access: toggle(filters.access, chip.value) })}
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
          {visibleTypeChips.map(chip => (
            <FacetChip
              key={chip.value}
              selected={typeChips.includes(chip.value)}
              onToggle={() => update({ type: toggle(filters.type, chip.value) })}
              startDecorator={PAGE_TYPE_ICONS[chip.value]}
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

function NoLivePages({ onShowAll }: { onShowAll: () => void }) {
  return (
    <EmptyState testId="artifact-library-empty-live">
      <Typography level="title-md">No live pages yet</Typography>
      <Typography level="body-sm" textColor="text.tertiary" sx={{ maxWidth: 460 }}>
        Publish an artifact to get a link you can share.
      </Typography>
      <Button
        variant="outlined"
        color="neutral"
        onClick={onShowAll}
        sx={{ mt: 1 }}
        data-testid="artifact-library-show-all-btn"
      >
        Show all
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
