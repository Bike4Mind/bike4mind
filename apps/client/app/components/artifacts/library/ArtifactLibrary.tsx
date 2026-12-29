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
import type { ArtifactAccessLevel, ArtifactListFacets } from '@bike4mind/common';
import { useArtifactLibrary } from '@client/app/hooks/data/artifacts';
import { useOrgArtifactList } from '@client/app/hooks/data/orgArtifacts';
import { useDebounceValue } from '@client/app/hooks/useDebouncedValue';
import { useSlashToFocus } from '@client/app/hooks/useSlashToFocus';
import { useArtifactLibraryView, type ArtifactLibraryView } from '@client/app/stores/useArtifactLibraryView';
import { PUBLISH_ACCESS_META } from '@client/app/components/common/PublishAccessBadge';
import { OrgArtifactList } from '@client/app/components/artifacts/organization/OrgArtifactList';
import { ArtifactLibraryTable, ArtifactLibraryTableSkeleton } from './ArtifactLibraryTable';
import { ArtifactLibraryGrid, ArtifactLibraryGridSkeleton } from './ArtifactLibraryGrid';
import { ArtifactFilterPopover, type FilterGroup } from './ArtifactFilterPopover';
import { StatusSegments } from './StatusSegments';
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

/** The access options the spec names. Domain- and project-gated pages still count toward Live. */
const ACCESS_OPTIONS: ArtifactAccessLevel[] = ['public', 'passphrase', 'organization', 'private'];

/** Replies and files are live pages only, so their options show only where they could match. */
const PAGE_TYPE_CHIPS: ReadonlySet<ArtifactTypeChipValue> = new Set(['reply', 'file']);

const toggle = <T,>(values: readonly T[] | undefined, value: T): T[] =>
  values?.includes(value) ? values.filter(existing => existing !== value) : [...(values ?? []), value];

const typeCount = (facets: ArtifactListFacets | undefined, types: readonly string[]) =>
  facets ? types.reduce((sum, type) => sum + (facets.byType[type] ?? 0), 0) : undefined;

export type ArtifactLibraryProps = {
  /** The filters, held in the `/artifacts` URL. */
  search: ArtifactLibrarySearch;
  onSearchChange: (next: ArtifactLibrarySearch) => void;
  /** The page title, set on the search's line of the toolbar. */
  heading?: React.ReactNode;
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
export const ArtifactLibrary: React.FC<ArtifactLibraryProps> = ({ search: filters, onSearchChange, heading }) => {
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
  const actions = useArtifactActions({ isOwner: true });
  const searchInputRef = useRef<HTMLInputElement>(null);
  useSlashToFocus(searchInputRef);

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

  const { isAvailable: hasOrgArtifacts, isHidden: orgArtifactsHidden } = useOrgArtifactList();
  // A link to the Organization segment opens the default view for someone who does not have it.
  const explicitStatus = filters.show === 'organization' && orgArtifactsHidden ? undefined : filters.show;
  const [liveFacet, setLiveFacet] = useState<number | undefined>(undefined);
  const { status, resolving, fellBackToAll } = useDefaultStatus(explicitStatus, liveFacet);
  const isOrganization = status === 'organization';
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
    // The Organization segment has its own list; this one then only feeds the other segments' counts.
    liveStatus: status === 'all' || isOrganization ? undefined : status,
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

  const isDimmed = isPlaceholderData && !isOrganization;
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
      !PAGE_TYPE_CHIPS.has(chip.value) ||
      typeChips.includes(chip.value) ||
      (status !== 'notPublished' && (facets?.byType[chip.types[0]] ?? 0) > 0)
  );

  const filterGroups: FilterGroup[] = [
    // Access narrows live pages only, so it is offered on Live once something is live. A level the URL
    // carries is always listed, so an active filter can be seen and removed.
    ...(status === 'live' && ((facets?.live ?? 0) > 0 || access.length > 0)
      ? [
          {
            id: 'access',
            label: 'Access',
            options: [...new Set([...ACCESS_OPTIONS, ...access])].map(value => ({
              value,
              label: PUBLISH_ACCESS_META[value].label,
              count: facets?.byAccess[value],
            })),
            selected: access,
            onToggle: (value: string) => update({ access: toggle(filters.access, value as ArtifactAccessLevel) }),
          },
        ]
      : []),
    {
      id: 'type',
      label: 'Type',
      options: visibleTypeChips.map(chip => ({
        value: chip.value,
        label: chip.label,
        count: typeCount(facets, chip.types),
      })),
      selected: typeChips,
      onToggle: (value: string) => update({ type: toggle(filters.type, value as ArtifactTypeChipValue) }),
    },
  ];

  const renderBody = () => {
    if (isOrganization) return <OrgArtifactList />;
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
      <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 2, rowGap: 1.5 }}>
        {heading && <Box sx={{ flex: '1 1 auto', minWidth: 0 }}>{heading}</Box>}
        <Input
          placeholder="Search artifacts"
          startDecorator={<SearchIcon />}
          endDecorator={
            <Box
              component="kbd"
              aria-hidden
              sx={{
                fontFamily: 'body',
                fontSize: 'xs',
                color: 'text.tertiary',
                px: 0.75,
                borderRadius: 'xs',
                border: '1px solid',
                borderColor: 'divider',
              }}
            >
              /
            </Box>
          }
          value={search}
          onChange={event => setSearch(event.target.value)}
          sx={{
            flex: '1 1 260px',
            maxWidth: { sm: 360 },
            minWidth: 0,
            // Search, filters and sorting work on the user's own artifacts only.
            display: isOrganization ? 'none' : undefined,
            ml: heading ? { sm: 'auto' } : undefined,
          }}
          slotProps={{
            input: {
              ref: searchInputRef,
              'data-testid': 'artifact-library-search-input',
              'aria-label': 'Search artifacts',
              'aria-keyshortcuts': '/',
            },
          }}
        />
      </Box>

      <Box
        sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', columnGap: 1, rowGap: 1, minWidth: 0 }}
        data-testid="artifact-library-filters"
      >
        <Box sx={{ maxWidth: '100%', overflowX: 'auto' }}>
          <StatusSegments
            value={status}
            onChange={selectStatus}
            facets={facets}
            showOrganization={hasOrgArtifacts || isOrganization}
          />
        </Box>
        {!isOrganization && (
          <ArtifactFilterPopover
            groups={filterGroups}
            onClearAll={() => update({ access: undefined, type: undefined })}
          />
        )}
        <Box sx={{ display: isOrganization ? 'none' : 'flex', alignItems: 'center', gap: 1, ml: 'auto' }}>
          <Select
            size="sm"
            variant="plain"
            value={sortKey}
            onChange={(_event, value) => value && update({ sortKey: value })}
            aria-label="Sort"
            sx={{ minWidth: 140 }}
            slotProps={{ button: { 'data-testid': 'artifact-library-sort-select' } as Record<string, unknown> }}
          >
            {(Object.keys(ARTIFACT_LIBRARY_SORTS) as ArtifactLibrarySortKey[]).map(key => (
              <Option key={key} value={key}>
                {ARTIFACT_LIBRARY_SORTS[key].label}
              </Option>
            ))}
          </Select>
          <ToggleButtonGroup
            size="sm"
            value={view}
            onChange={(_event, value: ArtifactLibraryView | null) => value && setView(value)}
            aria-label="View"
            data-testid="artifact-library-view-toggle"
          >
            <Tooltip title="Gallery" size="sm">
              <IconButton value="grid" aria-label="Grid">
                <GridViewIcon />
              </IconButton>
            </Tooltip>
            <Tooltip title="List" size="sm">
              <IconButton value="list" aria-label="List">
                <ViewListIcon />
              </IconButton>
            </Tooltip>
          </ToggleButtonGroup>
        </Box>
      </Box>

      {/* Stale rows stay on screen, dimmed and inert, while a filter or sort change loads. */}
      <Box
        sx={{
          opacity: isDimmed ? 0.6 : 1,
          pointerEvents: isDimmed ? 'none' : undefined,
          minWidth: 0,
        }}
        aria-busy={isDimmed}
      >
        {renderBody()}
      </Box>

      {!isOrganization && !isPending && !error && artifacts.length > 0 && (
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
