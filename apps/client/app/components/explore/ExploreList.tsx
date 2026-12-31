import React, { useMemo } from 'react';
import { Box, Button, Chip, ChipDelete, ToggleButtonGroup } from '@mui/joy';
import type { ExploreItem, ExplorePeriod } from '@bike4mind/common';
import BottomScrollObserver from '@client/app/components/BottomScrollObserver';
import type { UserOrganization } from '@client/app/hooks/useWorkingOrganization';
import { isExploreClosedError, isTeamAnswer, useExplorePages } from '@client/app/hooks/data/explore';
import { ExploreCard } from './ExploreCard';
import { ExploreLensChips } from './ExploreLensChips';
import { ExploreOwnerCallout, type AddablePages } from './ExploreOwnerCallout';
import { ExploreQuickLook } from './ExploreQuickLook';
import { ExploreSignUpStrip } from './ExploreSignUpStrip';
import { ExploreEmpty, ExploreError, ExploreNoResults } from './ExploreStates';
import { ExploreTagChips } from './ExploreTagChips';
import { ExploreTeamEmpty, ExploreTeamPanel } from './ExploreTeam';
import { gridSx, SkeletonCards } from './exploreGrid';
import { ROW_QUERY } from './exploreLayout';
import { DEFAULT_EXPLORE_PERIOD, isRankedTab, type ExploreListSearch, type ExploreSearch } from './exploreSearch';
import { ExploreSignInRedirect, useExploreVisitor } from './exploreVisitor';
import { useExploreSearchTracking, type TrackPageOpened } from './useExploreTracking';
import { useQuickLook } from './useQuickLook';

const PERIODS: ReadonlyArray<{ value: ExplorePeriod; label: string }> = [
  { value: 'day', label: 'Today' },
  { value: 'week', label: 'This week' },
  { value: 'month', label: 'This month' },
];

const NEXT_PAGE_SKELETONS = 4;
const INITIAL_SKELETONS = 8;

/** Pages can shift between fetches as ranks move, so a page seen earlier is kept where it first appeared. */
function uniqueByPublicId(items: ExploreItem[]): ExploreItem[] {
  const seen = new Set<string>();
  return items.filter(item => {
    if (seen.has(item.publicId)) return false;
    seen.add(item.publicId);
    return true;
  });
}

type FiltersProps = { search: ExploreListSearch; onSearchChange: (next: ExploreSearch) => void };

/** Lens chips, and on a ranked tab the period beside them (above them on a phone). */
function ExploreFilters({ search, onSearchChange }: FiltersProps) {
  return (
    <Box
      sx={{
        display: 'flex',
        flexDirection: 'column-reverse',
        flexShrink: 0,
        gap: 1.5,
        [ROW_QUERY]: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
      }}
    >
      <ExploreLensChips lens={search.lens} onLensChange={lens => onSearchChange({ ...search, lens })} />
      {isRankedTab(search.tab) && (
        <ToggleButtonGroup
          size="sm"
          value={search.period ?? DEFAULT_EXPLORE_PERIOD}
          onChange={(_event, period: ExplorePeriod | null) => period && onSearchChange({ ...search, period })}
          aria-label="Period"
          data-testid="explore-period"
          sx={{ flex: 'none', '& > *': { flex: 1 }, [ROW_QUERY]: { '& > *': { flex: 'none' } } }}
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

export type ExploreListProps = {
  search: ExploreListSearch;
  /** The viewer's organizations while the Your team tab is open, otherwise null. */
  teams: UserOrganization[] | null;
  addable: AddablePages;
  onSearchChange: (next: ExploreSearch) => void;
  onQuickLook: (item: ExploreItem) => void;
  onPageOpened: TrackPageOpened;
};

/** One full list with its filters: Trending, New, Most viewed or the viewer's team. */
export function ExploreList({ search, teams, addable, onSearchChange, onQuickLook, onPageOpened }: ExploreListProps) {
  const visitor = useExploreVisitor();
  const teamIds = teams?.map(team => team.id);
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
  } = useExplorePages(search, visitor ? 'public' : 'signed-in', teamIds);
  const otherTeam = Boolean(answer && teamIds && !isTeamAnswer(answer, teamIds));
  const data = otherTeam ? undefined : answer;

  const items = useMemo(() => uniqueByPublicId(data?.pages.flatMap(page => page.items) ?? []), [data]);
  const tags = data?.pages[0]?.rail?.tags ?? [];
  const membersOnlyCount = data?.pages[0]?.membersOnlyCount ?? 0;
  const ranked = isRankedTab(search.tab);
  const hasFilters = Boolean(search.q || search.tag || search.lens);
  // Placeholder results belong to the previous filter.
  useExploreSearchTracking(search.q, data && !isPlaceholderData ? items.length : null);
  const quickLook = useQuickLook(items, onQuickLook);

  const loadNextPage = () => {
    if (!isFetchingNextPage) void fetchNextPage();
  };

  if (visitor && !data && isExploreClosedError(error)) return <ExploreSignInRedirect />;

  const renderBody = () => {
    if ((otherTeam || (isError && !isFetchNextPageError)) && !data) {
      return <ExploreError onRetry={() => void refetch()} retrying={isRefetching} />;
    }
    if (!data) {
      return (
        <Box component="ul" sx={gridSx} data-testid="explore-loading">
          <SkeletonCards count={INITIAL_SKELETONS} />
        </Box>
      );
    }
    if (items.length === 0) {
      // The team's own empty state replaces its whole panel instead.
      if (!hasFilters) return teams ? null : <ExploreEmpty addable={addable} />;
      return (
        <ExploreNoResults
          term={[search.q, search.tag && `#${search.tag}`].filter(Boolean).join(' ')}
          onClear={() => onSearchChange({ tab: search.tab, period: search.period })}
        />
      );
    }
    return (
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2.5 }}>
        <Box component="ul" sx={gridSx} data-testid="explore-grid">
          {items.map((item, index) => (
            <li key={item.publicId}>
              <ExploreCard
                item={item}
                rank={ranked ? index + 1 : null}
                fromTeam={teams !== null}
                showTrend={teams !== null}
                onOpen={quickLook.open}
                onPageOpened={onPageOpened}
              />
            </li>
          ))}
          {isFetchingNextPage && <SkeletonCards count={NEXT_PAGE_SKELETONS} />}
        </Box>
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
      </Box>
    );
  };

  const nothingShared = Boolean(data) && !isPlaceholderData && items.length === 0 && !hasFilters;
  const list = (
    <>
      <ExploreFilters search={search} onSearchChange={onSearchChange} />
      {ranked && !search.tag && <ExploreTagChips tags={tags} onTagClick={tag => onSearchChange({ ...search, tag })} />}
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
    <>
      {!visitor && !teams && data && (items.length > 0 || hasFilters) && (
        <ExploreOwnerCallout membersOnlyCount={membersOnlyCount} addable={addable} />
      )}
      {teams && nothingShared && <ExploreTeamEmpty teams={teams} />}
      {teams && !nothingShared && (
        <ExploreTeamPanel teams={teams} testId="explore-team-list">
          {list}
        </ExploreTeamPanel>
      )}
      {!teams && list}
      {visitor && items.length > 0 && <ExploreSignUpStrip />}
      <ExploreQuickLook
        items={items}
        teamOnly={teams !== null}
        index={quickLook.index}
        onIndexChange={quickLook.step}
        onClose={quickLook.close}
        onPageOpened={onPageOpened}
      />
    </>
  );
}
