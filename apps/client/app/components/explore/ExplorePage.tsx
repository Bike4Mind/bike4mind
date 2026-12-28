import React, { useEffect, useMemo, useRef } from 'react';
import {
  Box,
  Button,
  Chip,
  ChipDelete,
  Input,
  Tab,
  TabList,
  Tabs,
  ToggleButtonGroup,
  Typography,
  tabClasses,
} from '@mui/joy';
import GroupIcon from '@mui/icons-material/Group';
import SearchIcon from '@mui/icons-material/Search';
import LocalFireDepartmentOutlinedIcon from '@mui/icons-material/LocalFireDepartmentOutlined';
import ScheduleOutlinedIcon from '@mui/icons-material/ScheduleOutlined';
import VisibilityOutlinedIcon from '@mui/icons-material/VisibilityOutlined';
import type { ExploreItem, ExplorePeriod, ExploreTab } from '@bike4mind/common';
import { EXPLORE_SEARCH_MAX_LENGTH } from '@bike4mind/common';
import BottomScrollObserver from '@client/app/components/BottomScrollObserver';
import { isExploreClosedError, isTeamAnswer, useExplorePages } from '@client/app/hooks/data/explore';
import { useDebounceValue } from '@client/app/hooks/useDebouncedValue';
import { useSlashToFocus } from '@client/app/hooks/useSlashToFocus';
import { useTeamOrg } from '@client/app/hooks/useTeamOrg';
import { scrollbarStyles } from '@client/app/utils/scrollbarStyles';
import { getBrandName } from '@client/config/general';
import { ExploreAudienceCallout } from './ExploreAudienceCallout';
import { ExploreCard } from './ExploreCard';
import { ExploreLensChips } from './ExploreLensChips';
import { ExploreQuickLook } from './ExploreQuickLook';
import { ExploreRail } from './ExploreRail';
import { ExploreSignUpStrip } from './ExploreSignUpStrip';
import { ExploreSpotlight } from './ExploreSpotlight';
import { ExploreTeamEmpty, ExploreTeamPanel, ExploreTeamShelf } from './ExploreTeam';
import { ExploreSignInRedirect, useExploreVisitor } from './exploreVisitor';
import { BAR_ROW_QUERY, EXPLORE_CONTAINER, TWO_COLUMN_QUERY } from './exploreLayout';
import {
  ExploreCardSkeleton,
  ExploreEmpty,
  ExploreError,
  ExploreNoResults,
  ExploreRailSkeleton,
  ExploreSpotlightSkeleton,
} from './ExploreStates';
import { useExploreTracking } from './useExploreTracking';
import { DEFAULT_EXPLORE_PERIOD, DEFAULT_EXPLORE_TAB, isRankedTab, type ExploreSearch } from './exploreSearch';
import { useQuickLook } from './useQuickLook';

export type ExplorePageProps = {
  search: ExploreSearch;
  onSearchChange: (next: ExploreSearch, options?: { replace?: boolean }) => void;
};

const TABS: ReadonlyArray<{ value: ExploreTab; label: string; Icon: typeof SearchIcon }> = [
  { value: 'trending', label: 'Trending', Icon: LocalFireDepartmentOutlinedIcon },
  { value: 'team', label: 'Your team', Icon: GroupIcon },
  { value: 'new', label: 'New', Icon: ScheduleOutlinedIcon },
  { value: 'views', label: 'Most viewed', Icon: VisibilityOutlinedIcon },
];

const PERIODS: ReadonlyArray<{ value: ExplorePeriod; label: string }> = [
  { value: 'day', label: 'Today' },
  { value: 'week', label: 'This week' },
  { value: 'month', label: 'This month' },
];

const SEARCH_DEBOUNCE_MS = 300;
const NEXT_PAGE_SKELETONS = 3;
const INITIAL_SKELETONS = 6;

const gridSx = {
  listStyle: 'none',
  m: 0,
  p: 0,
  display: 'grid',
  gap: 2,
  // min() keeps one column on a phone narrower than the card's minimum.
  gridTemplateColumns: 'repeat(auto-fill, minmax(min(15rem, 100%), 1fr))',
} as const;

/** Pages can shift between fetches as ranks move, so a page seen earlier is kept where it first appeared. */
function uniqueByPublicId(items: ExploreItem[]): ExploreItem[] {
  const seen = new Set<string>();
  return items.filter(item => {
    if (seen.has(item.publicId)) return false;
    seen.add(item.publicId);
    return true;
  });
}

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
    if (routeQ !== query) onSearchChange({ ...search, q: query || undefined }, { replace: true });
  }, [query, routeQ, search, onSearchChange]);

  return { value, setValue };
}

function ExploreHeader({ text, onTextChange }: { text: string; onTextChange: (value: string) => void }) {
  const inputRef = useRef<HTMLInputElement>(null);
  useSlashToFocus(inputRef);
  return (
    <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 2, rowGap: 1.5 }}>
      <Box sx={{ flex: '1 1 auto', minWidth: 0 }}>
        <Typography level="h2" component="h1">
          Explore
        </Typography>
        <Typography level="body-sm" textColor="text.tertiary">
          {`See what people are building with ${getBrandName()}.`}
        </Typography>
      </Box>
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
        sx={{ width: { xs: '100%', sm: '22.5rem' }, maxWidth: '100%', ml: { sm: 'auto' } }}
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
    </Box>
  );
}

function ExploreBar({
  tab,
  hasTeam,
  period,
  onTabChange,
  onPeriodChange,
}: {
  tab: ExploreTab;
  hasTeam: boolean;
  period: ExplorePeriod;
  onTabChange: (tab: ExploreTab) => void;
  onPeriodChange: (period: ExplorePeriod) => void;
}) {
  return (
    <Box
      sx={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'stretch',
        gap: 1.5,
        borderBottom: '1px solid',
        borderColor: 'divider',
        [BAR_ROW_QUERY]: { flexDirection: 'row', alignItems: 'center' },
      }}
    >
      <Tabs
        value={tab}
        onChange={(_event, value) => value !== null && onTabChange(value as ExploreTab)}
        aria-label="Explore views"
        sx={{ bgcolor: 'transparent', minWidth: 0, flex: '1 1 auto' }}
      >
        <TabList
          disableUnderline
          sx={{
            overflowX: 'auto',
            flexWrap: 'nowrap',
            scrollbarWidth: 'none',
            [`& .${tabClasses.root}`]: { bgcolor: 'transparent', flex: 'none', whiteSpace: 'nowrap' },
            [`& .${tabClasses.root}[aria-selected="true"]`]: { fontWeight: 'lg' },
          }}
        >
          {TABS.filter(({ value }) => value !== 'team' || hasTeam).map(({ value, label, Icon }) => (
            <Tab key={value} value={value} indicatorInset data-testid={`explore-tab-${value}`}>
              <Icon sx={{ fontSize: '1.125rem' }} />
              {label}
            </Tab>
          ))}
        </TabList>
      </Tabs>
      {isRankedTab(tab) && (
        <ToggleButtonGroup
          size="sm"
          value={period}
          onChange={(_event, value: ExplorePeriod | null) => value && onPeriodChange(value)}
          aria-label="Period"
          data-testid="explore-period"
          sx={{
            flex: 'none',
            mb: 1,
            '& > *': { flex: 1 },
            [BAR_ROW_QUERY]: { '& > *': { flex: 'none' } },
          }}
        >
          {PERIODS.map(({ value, label }) => (
            <Button key={value} value={value} data-testid={`explore-period-${value}`}>
              {label}
            </Button>
          ))}
        </ToggleButtonGroup>
      )}
    </Box>
  );
}

function TwoColumns({ main, rail, testId }: { main: React.ReactNode; rail: React.ReactNode; testId?: string }) {
  return (
    <Box
      data-testid={testId}
      sx={{
        display: 'grid',
        gridTemplateColumns: 'minmax(0, 1fr)',
        gap: '1.75rem',
        [TWO_COLUMN_QUERY]: { gridTemplateColumns: 'minmax(0, 1fr) 17.5rem' },
      }}
    >
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2.5, minWidth: 0 }}>{main}</Box>
      {rail && (
        <Box
          component="aside"
          sx={{
            display: { xs: 'none', sm: 'block' },
            [TWO_COLUMN_QUERY]: { alignSelf: 'start', position: 'sticky', top: 0 },
          }}
        >
          {rail}
        </Box>
      )}
    </Box>
  );
}

function SkeletonCards({ count }: { count: number }) {
  return (
    <>
      {Array.from({ length: count }, (_, index) => (
        <li key={`skeleton-${index}`}>
          <ExploreCardSkeleton />
        </li>
      ))}
    </>
  );
}

/** The gallery of pages their owners listed in Explore: Trending, New, Most viewed and the viewer's team, with search and tags. */
export function ExplorePage({ search: urlSearch, onSearchChange }: ExplorePageProps) {
  const visitor = useExploreVisitor();
  const teamOrg = useTeamOrg();
  const team = visitor ? null : teamOrg;
  // A Your team link opened without a team lands on the default tab.
  const search = useMemo(
    () => (urlSearch.tab === 'team' && !team ? { ...urlSearch, tab: undefined } : urlSearch),
    [urlSearch, team]
  );
  const tab = search.tab ?? DEFAULT_EXPLORE_TAB;
  const listedTeam = tab === 'team' ? team : null;
  const period = search.period ?? DEFAULT_EXPLORE_PERIOD;
  const { value: text, setValue: setText } = useSearchText(search, onSearchChange);
  const {
    data: answer,
    error,
    isError,
    isFetchNextPageError,
    isFetchingNextPage,
    hasNextPage,
    fetchNextPage,
    refetch,
    isRefetching,
    isPlaceholderData,
  } = useExplorePages(search, visitor ? 'public' : 'signed-in', listedTeam?.id);
  const otherTeam = Boolean(answer && listedTeam && !isTeamAnswer(answer, listedTeam.id));
  const data = otherTeam ? undefined : answer;

  const items = useMemo(() => uniqueByPublicId(data?.pages.flatMap(page => page.items) ?? []), [data]);
  const rail = data?.pages[0]?.rail;
  const membersOnlyCount = data?.pages[0]?.membersOnlyCount ?? 0;
  const ranked = isRankedTab(tab);
  const spotlight = tab === 'trending' ? items[0] : undefined;
  const gridItems = spotlight ? items.slice(1) : items;
  const rankOffset = spotlight ? 2 : 1;
  const hasFilters = Boolean(search.q || search.tag || search.lens);
  const { trackQuickLook, trackPageOpened } = useExploreTracking({
    tab,
    query: search.q,
    // Placeholder results belong to the previous filter.
    resultCount: data && !isPlaceholderData ? items.length : null,
  });
  const quickLook = useQuickLook(items, trackQuickLook);

  const clearFilters = () => onSearchChange({ tab: search.tab, period: search.period });
  const loadNextPage = () => {
    if (!isFetchingNextPage) void fetchNextPage();
  };

  if (visitor && !data && isExploreClosedError(error)) return <ExploreSignInRedirect />;

  const renderBody = () => {
    if ((otherTeam || (isError && !isFetchNextPageError)) && !data) {
      return <ExploreError onRetry={() => void refetch()} retrying={isRefetching} />;
    }
    if (!data) {
      if (listedTeam) {
        return (
          <Box component="ul" sx={gridSx} data-testid="explore-loading">
            <SkeletonCards count={INITIAL_SKELETONS} />
          </Box>
        );
      }
      return (
        <TwoColumns
          testId="explore-loading"
          main={
            <>
              {tab === 'trending' && <ExploreSpotlightSkeleton />}
              <Box component="ul" sx={gridSx}>
                <SkeletonCards count={INITIAL_SKELETONS} />
              </Box>
            </>
          }
          rail={<ExploreRailSkeleton />}
        />
      );
    }
    if (items.length === 0) {
      // The team's own empty state replaces its whole panel instead.
      if (!hasFilters) return listedTeam ? null : <ExploreEmpty />;
      return (
        <ExploreNoResults
          term={[search.q, search.tag && `#${search.tag}`].filter(Boolean).join(' ')}
          onClear={clearFilters}
        />
      );
    }
    const main = (
      <>
        {spotlight && (
          <ExploreSpotlight item={spotlight} period={period} onOpen={quickLook.open} onPageOpened={trackPageOpened} />
        )}
        {(gridItems.length > 0 || isFetchingNextPage) && (
          <Box component="ul" sx={gridSx} data-testid="explore-grid">
            {gridItems.map((item, index) => (
              <li key={item.publicId}>
                <ExploreCard
                  item={item}
                  rank={ranked ? index + rankOffset : null}
                  tab={tab}
                  period={period}
                  onOpen={quickLook.open}
                  onPageOpened={trackPageOpened}
                />
              </li>
            ))}
            {isFetchingNextPage && <SkeletonCards count={NEXT_PAGE_SKELETONS} />}
          </Box>
        )}
        {hasNextPage && !isFetchNextPageError && (
          <BottomScrollObserver isFetching={false} onBottomReached={loadNextPage} />
        )}
        {isFetchNextPageError && (
          <Box sx={{ display: 'flex', justifyContent: 'center' }}>
            <Button
              variant="outlined"
              color="neutral"
              loading={isFetchingNextPage}
              onClick={loadNextPage}
              data-testid="explore-load-more-btn"
            >
              Load more
            </Button>
          </Box>
        )}
      </>
    );
    // Team pages have no rail, so the grid takes the panel's full width.
    if (listedTeam) return <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2.5 }}>{main}</Box>;
    return (
      <TwoColumns
        main={main}
        rail={
          rail && (rail.creators.length > 0 || rail.tags.length > 0) ? (
            <ExploreRail rail={rail} onTagClick={tag => onSearchChange({ ...search, tag })} />
          ) : null
        }
      />
    );
  };

  // A search, tag or lens is about the public list, so the page then shows only that.
  const showTeamShelf = tab === 'trending' && !hasFilters;
  const nothingShared = Boolean(data) && !isPlaceholderData && items.length === 0 && !hasFilters;
  const list = (
    <>
      <ExploreLensChips lens={search.lens} onLensChange={lens => onSearchChange({ ...search, lens })} />
      {search.tag && (
        <Box>
          <Chip
            variant="soft"
            color="primary"
            data-testid="explore-tag-filter"
            endDecorator={
              <ChipDelete
                aria-label={`Remove #${search.tag}`}
                onDelete={() => onSearchChange({ ...search, tag: undefined })}
                data-testid="explore-tag-filter-clear"
              />
            }
          >
            #{search.tag}
          </Chip>
        </Box>
      )}
      {/* Stale results stay on screen, dimmed and inert, while a new filter loads. */}
      <Box
        aria-busy={isPlaceholderData}
        inert={isPlaceholderData || undefined}
        sx={{ opacity: isPlaceholderData ? 0.6 : 1, pointerEvents: isPlaceholderData ? 'none' : undefined }}
      >
        {renderBody()}
      </Box>
    </>
  );

  return (
    <Box
      data-testid="explore-page"
      sx={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        p: { xs: 2, sm: 3 },
        // With no side nav the page has the whole window: centre it at 85rem, scrollbar still at the edge.
        ...(visitor && { px: { xs: 2, sm: 'max(1.5rem, calc((100% - 85rem) / 2))' } }),
        minWidth: 0,
        gap: 2.5,
        overflowY: 'auto',
        containerType: 'inline-size',
        containerName: EXPLORE_CONTAINER,
        ...scrollbarStyles,
      }}
    >
      <ExploreHeader text={text} onTextChange={setText} />
      {!visitor && membersOnlyCount > 0 && <ExploreAudienceCallout count={membersOnlyCount} />}
      <ExploreBar
        tab={tab}
        hasTeam={team !== null}
        period={period}
        onTabChange={next => onSearchChange({ ...search, tab: next })}
        onPeriodChange={next => onSearchChange({ ...search, period: next })}
      />
      {showTeamShelf && team && (
        <ExploreTeamShelf
          team={team}
          onSeeAll={() => onSearchChange({ ...search, tab: 'team' })}
          onQuickLook={trackQuickLook}
          onPageOpened={trackPageOpened}
        />
      )}
      {listedTeam && nothingShared && <ExploreTeamEmpty team={listedTeam} />}
      {listedTeam && !nothingShared && (
        <ExploreTeamPanel team={listedTeam} testId="explore-team-list">
          {list}
        </ExploreTeamPanel>
      )}
      {!listedTeam && list}
      {visitor && items.length > 0 && <ExploreSignUpStrip />}
      <ExploreQuickLook
        items={items}
        teamOnly={listedTeam !== null}
        index={quickLook.index}
        onIndexChange={quickLook.step}
        onClose={quickLook.close}
        onPageOpened={trackPageOpened}
      />
    </Box>
  );
}

export default ExplorePage;
