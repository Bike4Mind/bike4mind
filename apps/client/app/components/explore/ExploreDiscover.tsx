import React, { useId, useMemo } from 'react';
import { Box, Button, Skeleton, Typography } from '@mui/joy';
import type { ExploreItem, ExploreSuggestion } from '@bike4mind/common';
import type { UserOrganization } from '@client/app/hooks/useWorkingOrganization';
import {
  EXPLORE_SHELF_SIZE,
  EXPLORE_STAGE_SIZE,
  isExploreClosedError,
  useExplorePopular,
  useExploreStage,
} from '@client/app/hooks/data/explore';
import { useExploreSuggestions } from '@client/app/hooks/data/exploreSuggestions';
import { ExploreCard } from './ExploreCard';
import { ExploreCreatorsRow } from './ExploreCreatorsRow';
import { ExploreMoodTiles } from './ExploreMoodTiles';
import { ExploreOwnerCallout, type AddablePages } from './ExploreOwnerCallout';
import { ExploreQuickLook } from './ExploreQuickLook';
import { ExploreSignUpStrip } from './ExploreSignUpStrip';
import { ExploreStage, stageSx } from './ExploreStage';
import { ExploreEmpty, ExploreError } from './ExploreStates';
import { ExploreSuggestions } from './ExploreSuggestions';
import { ExploreTeamShelf } from './ExploreTeam';
import { gridSx, SkeletonCards } from './exploreGrid';
import { FOUR_COLUMN_QUERY, ROW_QUERY } from './exploreLayout';
import type { ExploreSearch } from './exploreSearch';
import { ExploreSignInRedirect, useExploreVisitor } from './exploreVisitor';
import { useQuickLook } from './useQuickLook';
import type { TrackPageOpened } from './useExploreTracking';

const NO_SUGGESTIONS: ExploreSuggestion[] = [];

const POPULAR_SHOWN = 8;
const POPULAR_SHOWN_ON_PHONE = 4;
const NO_ITEMS: ExploreItem[] = [];

const pastCard = (count: number) => `& > li:nth-of-type(n + ${count + 1})`;
/** Shows only as many cards as fill whole rows: 4 in one or two columns, 6 in three, 8 in four. */
const popularSx = {
  ...gridSx,
  gridTemplateColumns: 'repeat(auto-fill, minmax(min(18rem, 100%), 1fr))',
  [pastCard(POPULAR_SHOWN_ON_PHONE)]: { display: 'none' },
  [ROW_QUERY]: {
    gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
    [pastCard(POPULAR_SHOWN_ON_PHONE)]: { display: 'block' },
    [pastCard(6)]: { display: 'none' },
  },
  [FOUR_COLUMN_QUERY]: { gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', [pastCard(6)]: { display: 'block' } },
} as const;

type SectionProps = { title: string; testId: string; onSeeAll?: () => void; children: React.ReactNode };

function Section({ title, testId, onSeeAll, children }: SectionProps) {
  const headingId = useId();
  return (
    <Box component="section" aria-labelledby={headingId} data-testid={testId} sx={{ minWidth: 0, flexShrink: 0 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, mb: 2 }}>
        <Typography id={headingId} level="title-lg" component="h2" fontWeight="xl" sx={{ minWidth: 0 }}>
          {title}
        </Typography>
        {onSeeAll && (
          <Button
            variant="plain"
            size="sm"
            onClick={onSeeAll}
            aria-label={`See all: ${title}`}
            data-testid={`${testId}-see-all-btn`}
            sx={{ ml: 'auto', my: -0.5, mr: -1, flex: 'none' }}
          >
            See all
          </Button>
        )}
      </Box>
      {children}
    </Box>
  );
}

function StageSkeleton() {
  return (
    <Box data-testid="explore-stage-skeleton" sx={stageSx(false)}>
      <Skeleton variant="rectangular" sx={{ width: '100%', height: '100%', borderRadius: '1.25rem' }} />
      <Box
        sx={{
          display: 'grid',
          gap: 1,
          gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
          [ROW_QUERY]: { gridTemplateColumns: 'minmax(0, 1fr)' },
        }}
      >
        {Array.from({ length: EXPLORE_STAGE_SIZE }, (_, index) => (
          <Skeleton
            key={index}
            variant="rectangular"
            sx={{ width: '100%', height: '100%', minHeight: '4rem', borderRadius: '1rem' }}
          />
        ))}
      </Box>
    </Box>
  );
}

export type ExploreDiscoverProps = {
  teams: UserOrganization[] | null;
  addable: AddablePages;
  /** The page's own heading, for focus to go to when what had it goes away. */
  headingRef: React.RefObject<HTMLHeadingElement | null>;
  onSearchChange: (next: ExploreSearch) => void;
  onQuickLook: (item: ExploreItem) => void;
  onPageOpened: TrackPageOpened;
};

/** Explore's landing page. Each section has its own Quick look, so stepping never crosses from one to another. */
export function ExploreDiscover({
  teams,
  addable,
  headingRef,
  onSearchChange,
  onQuickLook,
  onPageOpened,
}: ExploreDiscoverProps) {
  const visitor = useExploreVisitor();
  const list = visitor ? 'public' : 'signed-in';
  const stage = useExploreStage(list);
  const popular = useExplorePopular(list);
  const suggestions = useExploreSuggestions({ enabled: !visitor });

  const stageItems = stage.data?.pages[0]?.items ?? NO_ITEMS;
  const weekItems = popular.data?.pages[0]?.items ?? NO_ITEMS;
  // Held back until the stage settles, so a card is never drawn and then taken away as a repeat.
  const popularReady = Boolean(popular.data) && !stage.isPending;
  const popularItems = useMemo(() => {
    const onStage = new Set(stageItems.map(item => item.publicId));
    return weekItems.filter(item => !onStage.has(item.publicId)).slice(0, POPULAR_SHOWN);
  }, [stageItems, weekItems]);
  const creators = popular.data?.pages[0]?.rail?.creators ?? [];
  const membersOnlyCount = popular.data?.pages[0]?.membersOnlyCount ?? stage.data?.pages[0]?.membersOnlyCount ?? 0;

  const stageLook = useQuickLook(stageItems, onQuickLook);
  const popularLook = useQuickLook(popularItems, onQuickLook);

  const stageFailed = stage.isError && !stage.data;
  const popularFailed = popular.isError && !popular.data;
  if (visitor && [stage, popular].some(({ data, error }) => !data && isExploreClosedError(error))) {
    return <ExploreSignInRedirect />;
  }

  const hasPages = stageItems.length > 0 || weekItems.length > 0;
  const nothingListed = Boolean(stage.data && popular.data) && !hasPages;
  const retry = () => {
    if (stageFailed) void stage.refetch();
    if (popularFailed) void popular.refetch();
  };

  return (
    <Box
      data-testid="explore-discover"
      sx={{ display: 'flex', flexDirection: 'column', gap: '2.25rem', [ROW_QUERY]: { gap: '2.75rem' } }}
    >
      {/* Not before a page is known to be here: an empty Explore makes the same offer in its own panel. */}
      {!visitor && hasPages && <ExploreOwnerCallout membersOnlyCount={membersOnlyCount} addable={addable} />}
      {stage.isPending && <StageSkeleton />}
      {stageItems.length > 0 && <ExploreStage items={stageItems} onOpen={stageLook.open} onPageOpened={onPageOpened} />}
      {teams && (
        <ExploreTeamShelf
          teams={teams}
          onSeeAll={() => onSearchChange({ tab: 'team' })}
          onQuickLook={onQuickLook}
          onPageOpened={onPageOpened}
        />
      )}
      {nothingListed && <ExploreEmpty addable={addable} hasSuggestions={suggestions.length > 0} />}
      {/* Not before the stage above has its size, so the row does not jump. Stays mounted: a review can be open. */}
      {!visitor && (
        <ExploreSuggestions suggestions={stage.isPending ? NO_SUGGESTIONS : suggestions} pageHeadingRef={headingRef} />
      )}
      {(stageFailed || popularFailed) && (
        <ExploreError onRetry={retry} retrying={stage.isRefetching || popular.isRefetching} />
      )}
      {!popularFailed && (!popularReady || popularItems.length > 0) && (
        <Section
          title="Popular this week"
          testId="explore-popular"
          onSeeAll={() => onSearchChange({ tab: 'trending', period: 'week' })}
        >
          <Box component="ul" sx={popularSx}>
            {popularReady ? (
              popularItems.map(item => (
                <li key={item.publicId}>
                  <ExploreCard item={item} onOpen={popularLook.open} onPageOpened={onPageOpened} />
                </li>
              ))
            ) : (
              <SkeletonCards count={EXPLORE_SHELF_SIZE} />
            )}
          </Box>
        </Section>
      )}
      {hasPages && (
        <Section title="What are you in the mood for?" testId="explore-moods">
          <ExploreMoodTiles onPick={lens => onSearchChange({ tab: 'trending', lens })} />
        </Section>
      )}
      {creators.length > 0 && (
        <Section title="Rising creators" testId="explore-creators-section">
          <ExploreCreatorsRow creators={creators} />
        </Section>
      )}
      {visitor && hasPages && <ExploreSignUpStrip />}
      <ExploreQuickLook
        items={stageItems}
        teamOnly={false}
        index={stageLook.index}
        onIndexChange={stageLook.step}
        onClose={stageLook.close}
        onPageOpened={onPageOpened}
      />
      <ExploreQuickLook
        items={popularItems}
        teamOnly={false}
        index={popularLook.index}
        onIndexChange={popularLook.step}
        onClose={popularLook.close}
        onPageOpened={onPageOpened}
      />
    </Box>
  );
}
