import React, { useCallback, useId } from 'react';
import { Link as RouterLink } from '@tanstack/react-router';
import { Box, Button, Sheet, Typography } from '@mui/joy';
import type { Theme } from '@mui/joy/styles';
import GroupIcon from '@mui/icons-material/Group';
import LockOutlinedIcon from '@mui/icons-material/LockOutlined';
import type { ExploreItem } from '@bike4mind/common';
import type { UserOrganization } from '@client/app/hooks/useWorkingOrganization';
import { EXPLORE_SHELF_SIZE, isTeamAnswer, useExploreTeamShelf } from '@client/app/hooks/data/explore';
import { ExploreCard } from './ExploreCard';
import { ExploreQuickLook } from './ExploreQuickLook';
import { ExploreCardSkeleton } from './ExploreStates';
import { FOUR_COLUMN_QUERY, ROW_QUERY, visuallyHiddenSx } from './exploreLayout';
import { useQuickLook } from './useQuickLook';
import type { TrackPageOpened } from './useExploreTracking';

/** One organization goes by its name. With several, each card names its own. */
const teamLabel = (teams: UserOrganization[]) =>
  teams.length > 1 ? 'your organizations' : teams[0]?.name?.trim() || 'your team';
const membersOf = (teams: UserOrganization[]) =>
  teams.length > 1 ? "members of a page's organization" : `members of ${teamLabel(teams)}`;

/** The tinted room team pages live in, so one is never mistaken for a public page. Full-bleed on a phone. */
const panelSx = (theme: Theme) => ({
  display: 'flex',
  flexDirection: 'column',
  gap: 2,
  minWidth: 0,
  flexShrink: 0,
  mx: { xs: -2, sm: 0 },
  px: { xs: 2, sm: 2.5 },
  py: { xs: 2.25, sm: 2.5 },
  borderRadius: { xs: 0, sm: '1.25rem' },
  border: '1px solid',
  borderInlineWidth: { xs: 0, sm: '1px' },
  borderColor: `rgba(${theme.vars.palette.primary.mainChannel} / 0.24)`,
  bgcolor: `rgba(${theme.vars.palette.primary.mainChannel} / 0.09)`,
});

type ExploreTeamPanelProps = {
  teams: UserOrganization[];
  testId: string;
  action?: React.ReactNode;
  children: React.ReactNode;
};

/** A section of the viewer's team's pages: named after the team when there is one, and marked as seen by nobody else. */
export function ExploreTeamPanel({ teams, testId, action, children }: ExploreTeamPanelProps) {
  const headingId = useId();
  const name = teamLabel(teams);
  return (
    <Sheet component="section" variant="plain" aria-labelledby={headingId} data-testid={testId} sx={panelSx}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, minWidth: 0 }}>
        <Typography
          id={headingId}
          level="title-lg"
          component="h2"
          fontWeight="xl"
          title={name}
          sx={{ display: 'flex', minWidth: 0, whiteSpace: 'pre' }}
        >
          {'From '}
          <Box component="span" sx={{ maxWidth: '12rem', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {name}
          </Box>
        </Typography>
        <Box
          title={`Only ${membersOf(teams)} see this`}
          data-testid="explore-team-note"
          sx={{
            position: 'relative',
            display: 'flex',
            alignItems: 'center',
            gap: 0.5,
            flex: 'none',
            color: 'text.secondary',
            fontSize: 'sm',
          }}
        >
          <LockOutlinedIcon sx={{ fontSize: '1rem' }} />
          <Box
            component="span"
            sx={{
              // Narrow: the icon stands alone, with the text still there for a screen reader.
              ...visuallyHiddenSx,
              [ROW_QUERY]: { position: 'static', width: 'auto', height: 'auto', clipPath: 'none' },
            }}
          >
            Only your team sees this
          </Box>
        </Box>
        {action && <Box sx={{ ml: 'auto', flex: 'none' }}>{action}</Box>}
      </Box>
      {children}
    </Sheet>
  );
}

/** What a team that has shared nothing sees in place of its section. */
export function ExploreTeamEmpty({ teams }: { teams: UserOrganization[] }) {
  const headingId = useId();
  const name = teamLabel(teams);
  return (
    <Sheet
      component="section"
      variant="plain"
      aria-labelledby={headingId}
      data-testid="explore-team-empty"
      sx={theme => ({
        ...panelSx(theme),
        alignItems: 'flex-start',
        [ROW_QUERY]: { flexDirection: 'row', alignItems: 'center' },
      })}
    >
      <Box
        aria-hidden
        sx={{
          width: '3rem',
          height: '3rem',
          flex: 'none',
          display: 'grid',
          placeItems: 'center',
          borderRadius: '1rem',
          bgcolor: 'primary.solidBg',
          color: 'primary.solidColor',
          '--Icon-color': 'currentColor',
        }}
      >
        <GroupIcon />
      </Box>
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography id={headingId} level="title-md" component="h2" fontWeight="xl" sx={{ overflowWrap: 'anywhere' }}>
          {`Nothing from ${name} yet`}
        </Typography>
        <Typography level="body-sm" textColor="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
          {`Share a page with your team and it shows up here. Only ${membersOf(teams)} will see it.`}
        </Typography>
      </Box>
      <Button component={RouterLink} to="/artifacts" data-testid="explore-team-artifacts-btn" sx={{ flex: 'none' }}>
        Go to my artifacts
      </Button>
    </Sheet>
  );
}

const NO_ITEMS: ExploreItem[] = [];

const rowSx = {
  // Room for the cards' focus ring and hover lift, which a scrolling box would clip.
  m: -0.75,
  p: 0.75,
  scrollPadding: '0.375rem',
  display: 'grid',
  gridAutoFlow: 'column',
  gridAutoColumns: '72%',
  gap: 2,
  overflowX: 'auto',
  scrollSnapType: 'x mandatory',
  scrollbarWidth: 'none',
  '& > *': { scrollSnapAlign: 'start', minWidth: 0 },
  [ROW_QUERY]: { gridAutoColumns: 'calc((100% - 2rem) / 3)' },
  [FOUR_COLUMN_QUERY]: { gridAutoColumns: 'calc((100% - 3rem) / 4)' },
} as const;

type ExploreTeamShelfProps = {
  teams: UserOrganization[];
  onSeeAll: () => void;
  onQuickLook: (item: ExploreItem) => void;
  onPageOpened: TrackPageOpened;
};

/** The team's newest pages, above the public ones. Has its own Quick look, so the two never step into each other. */
export function ExploreTeamShelf({ teams, onSeeAll, onQuickLook, onPageOpened }: ExploreTeamShelfProps) {
  const { data, isError } = useExploreTeamShelf(teams.map(team => team.id));
  const items = data?.pages[0]?.items ?? NO_ITEMS;
  const quickLook = useQuickLook(items, onQuickLook);
  const openedFromShelf = useCallback<TrackPageOpened>(item => onPageOpened(item, 'team_shelf'), [onPageOpened]);

  if (
    isError ||
    (data &&
      !isTeamAnswer(
        data,
        teams.map(team => team.id)
      ))
  )
    return null;
  if (data && items.length === 0) return <ExploreTeamEmpty teams={teams} />;
  return (
    <>
      <ExploreTeamPanel
        teams={teams}
        testId="explore-team-shelf"
        action={
          <Button
            variant="plain"
            size="sm"
            onClick={onSeeAll}
            data-testid="explore-team-see-all-btn"
            sx={{ my: -0.5, mr: -1 }}
          >
            See all
          </Button>
        }
      >
        <Box role="group" aria-label={`Pages from ${teamLabel(teams)}`} tabIndex={0} sx={rowSx}>
          {data
            ? items.map(item => (
                <ExploreCard
                  key={item.publicId}
                  item={item}
                  fromTeam
                  onOpen={quickLook.open}
                  onPageOpened={openedFromShelf}
                />
              ))
            : Array.from({ length: EXPLORE_SHELF_SIZE }, (_, index) => <ExploreCardSkeleton key={index} />)}
        </Box>
      </ExploreTeamPanel>
      <ExploreQuickLook
        items={items}
        teamOnly
        index={quickLook.index}
        onIndexChange={quickLook.step}
        onClose={quickLook.close}
        onPageOpened={onPageOpened}
      />
    </>
  );
}
