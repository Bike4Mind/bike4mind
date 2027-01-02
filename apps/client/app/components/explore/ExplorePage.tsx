import React, { useEffect, useMemo, useRef } from 'react';
import { Box, Button, Input, Tab, TabList, Tabs, Typography, tabClasses } from '@mui/joy';
import AddIcon from '@mui/icons-material/Add';
import SearchIcon from '@mui/icons-material/Search';
import type { ExploreView } from '@bike4mind/common';
import { EXPLORE_SEARCH_MAX_LENGTH } from '@bike4mind/common';
import { useDebounceValue } from '@client/app/hooks/useDebouncedValue';
import { useAddablePagesCount } from '@client/app/hooks/data/explore';
import { useSlashToFocus } from '@client/app/hooks/useSlashToFocus';
import { useWorkingOrganization } from '@client/app/hooks/useWorkingOrganization';
import { scrollbarStyles } from '@client/app/utils/scrollbarStyles';
import { ExploreAddPagesDialog } from './ExploreAddPagesDialog';
import { ExploreDiscover } from './ExploreDiscover';
import { ExploreGridLoading } from './exploreGrid';
import { ExploreList } from './ExploreList';
import type { AddablePages } from './ExploreOwnerCallout';
import { ExploreError } from './ExploreStates';
import { useExploreVisitor } from './exploreVisitor';
import { EXPLORE_CONTAINER, ROW_QUERY, visuallyHiddenSx } from './exploreLayout';
import { useAddPagesDialog } from './useAddPagesDialog';
import { useExploreTracking } from './useExploreTracking';
import { resolveExploreView, type ExploreSearch } from './exploreSearch';

export type ExplorePageProps = {
  search: ExploreSearch;
  onSearchChange: (next: ExploreSearch, options?: { replace?: boolean }) => void;
};

const TABS: ReadonlyArray<{ value: ExploreView; label: string }> = [
  { value: 'discover', label: 'Discover' },
  { value: 'team', label: 'Your team' },
  { value: 'trending', label: 'Trending' },
  { value: 'new', label: 'New' },
  { value: 'views', label: 'Most viewed' },
];

const SEARCH_DEBOUNCE_MS = 300;

/** The search box, its text held locally and written to the URL once typing settles. */
function useSearchText(search: ExploreSearch, onSearchChange: ExplorePageProps['onSearchChange']) {
  const { value, debouncedValue, setValue, setValueImmediately } = useDebounceValue(search.q ?? '', SEARCH_DEBOUNCE_MS);
  const query = debouncedValue.trim();
  const routeQ = search.q ?? '';

  // Two-way sync, as in ArtifactLibrary: each side acts only when its own value changes, so a
  // navigation (Back, Clear filters) is never mistaken for an edit and written back over itself.
  const seenRouteQ = useRef(routeQ);
  useEffect(() => {
    if (routeQ === seenRouteQ.current) return;
    seenRouteQ.current = routeQ;
    if (routeQ !== query) setValueImmediately(routeQ);
  }, [routeQ, query, setValueImmediately]);

  const seenQuery = useRef(query);
  useEffect(() => {
    if (query === seenQuery.current) return;
    seenQuery.current = query;
    if (routeQ === query) return;
    // Discover has no results of its own, so a search there opens Trending, with Back leading to Discover.
    const view = resolveExploreView(search);
    const fromDiscover = view === 'discover';
    onSearchChange(
      { ...search, tab: fromDiscover ? 'trending' : view, q: query || undefined },
      { replace: !fromDiscover }
    );
  }, [query, routeQ, search, onSearchChange]);

  return { value, setValue };
}

type HeaderProps = {
  view: ExploreView;
  hasTeam: boolean;
  onViewChange: (view: ExploreView) => void;
  text: string;
  onTextChange: (value: string) => void;
  /** Absent while there is nothing of the viewer's to add. */
  onAddPages?: AddablePages['onChoose'];
  headingRef: React.Ref<HTMLHeadingElement>;
  addButtonRef: React.Ref<HTMLButtonElement>;
};

type AddPagesButtonProps = { onClick: AddablePages['onChoose']; buttonRef: React.Ref<HTMLButtonElement> };

function AddPagesButton({ onClick, buttonRef }: AddPagesButtonProps) {
  return (
    <Button
      ref={buttonRef}
      variant="outlined"
      color="neutral"
      aria-label="Add pages"
      onClick={onClick}
      data-testid="explore-add-pages-btn"
      sx={{
        // A round icon beside the search box on a phone, the full button after it otherwise.
        order: -1,
        flex: 'none',
        width: '2.5rem',
        height: '2.5rem',
        p: 0,
        borderRadius: 'xl',
        [ROW_QUERY]: { order: 0, width: 'auto', px: 2, gap: 0.75 },
      }}
    >
      <AddIcon />
      <Box component="span" sx={{ display: 'none', [ROW_QUERY]: { display: 'inline' } }}>
        Add pages
      </Box>
    </Button>
  );
}

function ExploreHeader({
  view,
  hasTeam,
  onViewChange,
  text,
  onTextChange,
  onAddPages,
  headingRef,
  addButtonRef,
}: HeaderProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  useSlashToFocus(inputRef);
  return (
    <Box
      sx={{
        position: 'relative',
        display: 'flex',
        flexWrap: 'wrap',
        flexShrink: 0,
        alignItems: 'center',
        columnGap: 2.5,
        rowGap: 1.5,
      }}
    >
      <Typography
        ref={headingRef}
        component="h1"
        // Takes focus when the picker closes and the button that opened it is gone.
        tabIndex={-1}
        textColor="text.primary"
        sx={{
          // On a phone the app's own bar already names the page.
          ...visuallyHiddenSx,
          outline: 'none',
          fontSize: '1.75rem',
          fontWeight: 800,
          letterSpacing: '-0.02em',
          [ROW_QUERY]: { position: 'static', width: 'auto', height: 'auto', clipPath: 'none' },
        }}
      >
        Explore
      </Typography>
      <Tabs
        value={view}
        onChange={(_event, value) => value !== null && onViewChange(value as ExploreView)}
        aria-label="Explore views"
        sx={{
          bgcolor: 'transparent',
          flex: '1 1 100%',
          minWidth: 0,
          maxWidth: '100%',
          [ROW_QUERY]: { flex: '0 1 auto' },
        }}
      >
        <TabList
          disableUnderline
          sx={{
            gap: 0.5,
            overflowX: 'auto',
            flexWrap: 'nowrap',
            scrollbarWidth: 'none',
            [`& .${tabClasses.root}`]: {
              flex: 'none',
              whiteSpace: 'nowrap',
              minHeight: '2.25rem',
              px: 1.75,
              borderRadius: 'xl',
              bgcolor: 'transparent',
              fontWeight: 'lg',
            },
            [`& .${tabClasses.root}:not([aria-selected="true"]):hover`]: { bgcolor: 'background.level1' },
            [`& .${tabClasses.root}[aria-selected="true"]`]: { bgcolor: 'text.primary', color: 'background.body' },
          }}
        >
          {TABS.filter(({ value }) => value !== 'team' || hasTeam).map(({ value, label }) => (
            <Tab key={value} value={value} disableIndicator data-testid={`explore-tab-${value}`}>
              {label}
            </Tab>
          ))}
        </TabList>
      </Tabs>
      <Input
        placeholder="Search pages, tags or creators"
        startDecorator={<SearchIcon />}
        endDecorator={
          <Box
            component="kbd"
            aria-hidden
            sx={{
              display: { xs: 'none', sm: 'inline-block' },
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
        value={text}
        onChange={event => onTextChange(event.target.value)}
        sx={{
          order: -1,
          flex: '1 1 0',
          minWidth: 0,
          borderRadius: 'xl',
          [ROW_QUERY]: { order: 0, flex: '1 1 14rem', maxWidth: '20rem', ml: 'auto' },
        }}
        slotProps={{
          input: {
            ref: inputRef,
            // The URL drops a longer q, which would then clear the box mid-typing.
            maxLength: EXPLORE_SEARCH_MAX_LENGTH,
            'aria-label': 'Search Explore',
            'data-testid': 'explore-search-input',
          },
        }}
      />
      {onAddPages && <AddPagesButton onClick={onAddPages} buttonRef={addButtonRef} />}
    </Box>
  );
}

/** The gallery of pages their owners listed in Explore: a landing page, and full lists one tab away. */
export function ExplorePage({ search: urlSearch, onSearchChange }: ExplorePageProps) {
  const visitor = useExploreVisitor();
  const { organizations, isLoading, isError, refetch } = useWorkingOrganization(null, { enabled: !visitor });
  const teams = organizations.length === 0 ? null : organizations;
  const teamsUnknown = !teams && (isLoading || isError);
  // A Your team link opened without a team lands on the default tab.
  const search = useMemo(
    () => (urlSearch.tab === 'team' && !teams && !teamsUnknown ? { ...urlSearch, tab: undefined } : urlSearch),
    [urlSearch, teams, teamsUnknown]
  );
  const view = resolveExploreView(search);
  const { value: text, setValue: setText } = useSearchText(search, onSearchChange);
  const { trackQuickLook, trackPageOpened } = useExploreTracking(view);
  const addableCount = useAddablePagesCount();
  const addPages = useAddPagesDialog();
  const addable = { count: visitor ? 0 : addableCount, onChoose: addPages.open };

  return (
    <Box
      data-testid="explore-page"
      sx={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        // Centred at 85rem, with the scrollbar still at the edge.
        py: { xs: 2, sm: 3 },
        px: { xs: 2, sm: 'max(1.5rem, calc((100% - 85rem) / 2))' },
        minWidth: 0,
        gap: 2.5,
        overflowY: 'auto',
        containerType: 'inline-size',
        containerName: EXPLORE_CONTAINER,
        ...scrollbarStyles,
      }}
    >
      <ExploreHeader
        view={view}
        hasTeam={teams !== null || view === 'team'}
        // The list tabs share their filters; Discover has none.
        onViewChange={next => onSearchChange(next === 'discover' ? {} : { ...search, tab: next })}
        text={text}
        onTextChange={setText}
        onAddPages={addable.count > 0 ? addable.onChoose : undefined}
        headingRef={addPages.headingRef}
        addButtonRef={addPages.addButtonRef}
      />
      {view === 'discover' ? (
        <ExploreDiscover
          teams={teams}
          addable={addable}
          headingRef={addPages.headingRef}
          onSearchChange={onSearchChange}
          onQuickLook={trackQuickLook}
          onPageOpened={trackPageOpened}
        />
      ) : view === 'team' && isError ? (
        <ExploreError onRetry={() => void refetch()} retrying={false} />
      ) : view === 'team' && !teams ? (
        <ExploreGridLoading />
      ) : (
        <ExploreList
          search={{ ...search, tab: view }}
          teams={view === 'team' ? teams : null}
          addable={addable}
          onSearchChange={onSearchChange}
          onQuickLook={trackQuickLook}
          onPageOpened={trackPageOpened}
        />
      )}
      {addPages.isOpen && (
        <ExploreAddPagesDialog
          onClose={addPages.close}
          onAdded={addPages.added}
          onSeeAdded={() => onSearchChange({ tab: 'new' })}
        />
      )}
    </Box>
  );
}

export default ExplorePage;
