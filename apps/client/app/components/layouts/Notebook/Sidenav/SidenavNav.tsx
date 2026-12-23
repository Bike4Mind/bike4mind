import { Box, Chip, Divider, Dropdown, Menu, MenuButton, MenuItem, Typography } from '@mui/joy';
import { useTheme, type Theme } from '@mui/joy/styles';
import { useNavigate, useLocation } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { Fragment, ReactNode, useEffect, useRef, useState } from 'react';
import FolderSharedIcon from '@mui/icons-material/FolderSharedOutlined';
import SmartToyOutlinedIcon from '@mui/icons-material/SmartToyOutlined';
import AutorenewOutlinedIcon from '@mui/icons-material/AutorenewOutlined';
import HubOutlinedIcon from '@mui/icons-material/HubOutlined';
import GroupsOutlinedIcon from '@mui/icons-material/GroupsOutlined';
import CastleOutlinedIcon from '@mui/icons-material/CastleOutlined';
import Diversity3OutlinedIcon from '@mui/icons-material/Diversity3Outlined';
import WidgetsOutlinedIcon from '@mui/icons-material/WidgetsOutlined';
import ExploreOutlinedIcon from '@mui/icons-material/ExploreOutlined';
import FunctionsIcon from '@mui/icons-material/Functions';
import StorefrontOutlinedIcon from '@mui/icons-material/StorefrontOutlined';
import SettingsOutlinedIcon from '@mui/icons-material/SettingsOutlined';
import PermMediaOutlinedIcon from '@mui/icons-material/PermMediaOutlined';
import ExtensionOutlinedIcon from '@mui/icons-material/ExtensionOutlined';
import FormatListBulletedIcon from '@mui/icons-material/FormatListBulleted';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import { canAccessTavern, FirstRunEvents } from '@bike4mind/common';
import { premiumRoutes } from '@client/app/premium-generated/premiumRoutes.generated';
import { premiumNavItems } from '@client/app/premium-generated/premiumNavItems.generated';
import { filterVisiblePremiumNavItems } from '@client/app/utils/premiumNav';
import { useEntitlements } from '@client/app/hooks/data/entitlements';
import { useFeatureEnabled } from '@client/app/hooks/useFeatureEnabled';
import { useLoopsEnabled } from '@client/app/components/Loops/LoopsGate';
import { useSpacesEnabled } from '@client/app/hooks/useSpacesEnabled';
import { useUser } from '@client/app/contexts/UserContext';
import { userIsDeveloper } from '@client/app/utils/user';
import { isUnderRoutePrefix, useVisibleWorkspaces } from '@client/app/hooks/data/workspaceAccess';
import { WorkspaceIcon } from '@client/app/components/Session/workspaceIcons';
import { useMeetingsAccess } from '@client/app/hooks/data/meetings';
import { useCallableFunctionsEnabled } from '@client/app/hooks/data/callableFunctions';
import { useExploreEnabled } from '@client/app/hooks/useExploreEnabled';
import { useFileBrowser } from '@client/app/components/Files/Browser';
import { useIsMobile } from '@client/app/hooks/useIsMobile';
import { useGearsNavSignal } from '@client/app/hooks/useVisibleGears';
import { useHasVisitedExplore } from '@client/app/stores/useExploreVisited';
import { firstUsableStudioModality } from '@client/app/components/Studio/studioModality';
import { useAudioProviders } from '@client/app/hooks/data/audioProviders';
import { useMusicModels } from '@client/app/hooks/data/musicGenerations';
import { useVideoModels } from '@client/app/hooks/data/videoGenerations';
import { inviteBlue, rewardGreen } from '@client/app/components/common/gearRewardStyles';
import { useNotebookLayout } from '..';
import { useLogEvent } from '@client/app/hooks/data/analytics';
import { claimFirstRunImpression } from '@client/app/utils/firstRunImpression';
import { menuItemListSx, menuRowSx, menuSurfaceSx } from './menuSurfaceSx';
import { NavIcon, NewActionIcon, SIDENAV, SidenavNavRow, SidenavNavStack, navLabelSx, navRowSx } from './kit';

/** Rows kept at the top in the unified-scroll sidebar's pinned section. */
const PINNED_COUNT = 2;
/** Past this many rows, the lowest-priority ones fold into a More menu; More counts toward it. */
const MAX_NAV_ROWS = 8;

/** Shared by the tags on the right of a row: labels, not controls - the row
 *  under them is what gets clicked. */
const navTagSx = {
  '--Chip-minHeight': `${SIDENAV.tagHeight}px`,
  // 13px, as on the Gears page's credit chips.
  fontSize: '13px',
  pointerEvents: 'none',
  // Ellipsizes (Joy's label slot) when even a line of its own is too narrow; the full text stays in the DOM.
  minWidth: 0,
  maxWidth: '100%',
} as const;

/** Start here, and the tags overlays put on their rows: an invitation, outlined in the primary blue. */
const inviteTagSx = (theme: Theme) => {
  const blue = inviteBlue(theme);
  return {
    color: blue.ink,
    backgroundColor: blue.fill,
    backgroundImage: blue.wash,
    border: `1px solid ${blue.stroke}`,
  };
};

/** The tag an overlay's nav item names for its row (`PremiumNavDescriptor.useSidebarTag`). A component
 *  of its own so the overlay's hook runs unconditionally, whichever rows the user can see. */
const PremiumNavTag = ({ useTag, testId }: { useTag: () => string | null; testId: string }) => {
  const theme = useTheme();
  const label = useTag();
  if (!label) return null;
  return (
    <Chip size="sm" variant="soft" color="neutral" data-testid={testId} sx={{ ...navTagSx, ...inviteTagSx(theme) }}>
      {label}
    </Chip>
  );
};

type NavItem = {
  key: string;
  label: string;
  icon: ReactNode;
  isActive: boolean;
  onClick: () => void;
  // Renders a thin separator above this row, to set a utility item apart from the
  // workspace destinations above it.
  dividerAbove?: boolean;
  // Pinned to the row's right edge.
  trailing?: ReactNode;
  // Lower stays in the nav longer once rows overflow MAX_NAV_ROWS; within a tie the later row folds first.
  priority: number;
};

/**
 * Primary sidebar navigation - a vertical icon list (New Chat, Files Manager, Live Artifacts, Loops, Projects,
 * contributed workspaces, Tavern). Workspaces and Tavern keep the same entitlement gating as the footer menu, and
 * Agents follows the `enableAgents` flag and Loops the admin `EnableLoops` setting. The active row is highlighted by route (Files Manager
 * by the file-browser drawer's open state, since it isn't a route). Past MAX_NAV_ROWS rows, the
 * lowest-priority ones fold into a trailing More menu; the pinned rows never fold.
 */
const SidenavNav = ({ section = 'all' }: { section?: 'pinned' | 'scroll' | 'all' }) => {
  const theme = useTheme();
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const currentUser = useUser(s => s.currentUser);
  const isAdmin = useUser(s => s.isAdmin);
  const { isFeatureEnabled } = useFeatureEnabled();
  const { open: fileBrowserOpen, setOpen: setFileBrowserOpen } = useFileBrowser();
  const isMobile = useIsMobile();
  const setOpenSideNav = useNotebookLayout(s => s.setOpenSideNav);
  const { mutate: logEvent } = useLogEvent();
  const startHereShownRef = useRef(false);
  const [moreOpen, setMoreOpen] = useState(false);

  const isAgentsEnabled = isFeatureEnabled('enableAgents');
  const isLoopsEnabled = useLoopsEnabled();
  // Hidden until the authenticated settings land: EnableSpaces is not in the public projection.
  const { enabled: isSpacesEnabled } = useSpacesEnabled();
  // Contributed workspaces with a primary nav row, for users who can open them and have not hidden
  // them in Settings (display only; the route itself stays reachable).
  const visibleWorkspaces = useVisibleWorkspaces();
  const navWorkspaces = visibleWorkspaces.filter(surface => surface.primaryNav);
  // /meetings is a codegen-mounted premium route. The hook folds the route-exists check in
  // with product access, so an open-core build has no row and no dead-end.
  const isMeetingsEnabled = useMeetingsAccess();
  const callableFunctionsEnabled = useCallableFunctionsEnabled();
  const { enabled: exploreEnabled } = useExploreEnabled();
  // /tavern is a codegen-mounted premium route; builds without the overlay
  // (open core) have no such route, so the entry must hide or it dead-ends.
  const tavernRouteExists = premiumRoutes.some(route => route.path.startsWith('/tavern'));
  const isTavernEnabled = tavernRouteExists && canAccessTavern(currentUser);
  // Bob (premium overlay) is a codegen-mounted `/bob` route contributed as a
  // premium nav item. Surface it in the main sidebar only when the overlay contributes it
  // AND filterVisiblePremiumNavItems shows it (the same gate as ProfileMenu); open-core builds
  // (no overlay -> empty premiumNavItems) hide the row instead of dead-ending on a missing route.
  const isStaff = isAdmin || userIsDeveloper(currentUser);
  const { data: entitlements } = useEntitlements();
  const visibleNavItems = filterVisiblePremiumNavItems(premiumNavItems, entitlements, currentUser?.tags, isStaff);
  const bobNavItem = visibleNavItems.find(item => item.path === '/bob');
  // The row uses the icon the overlay contributes with its nav item (the same one ProfileMenu
  // renders), falling back to a stock glyph when it contributes none.
  const BobIcon = bobNavItem?.icon;
  // Nav items an overlay opts into the sidebar (`sidebar: true`), under the same gate as Bob
  // and drawn the same way. Bob keeps its dedicated row, so its path is skipped rather than drawn twice.
  // Keyed by path, prefixed so a contributed row can never collide with a core row's key or test id.
  // Paths that differ only in punctuation map to one key, so the first such item wins rather than
  // two rows sharing a React key and a test id.
  const sidebarNavItems = visibleNavItems
    .filter(item => item.sidebar && item.path !== '/bob')
    .map(item => ({ item, key: `premium${item.path.replace(/[^a-z0-9]+/gi, '-')}` }))
    .filter(({ key }, index, all) => all.findIndex(other => other.key === key) === index);
  // Gears no longer gates navigation. A feature's row is always present; the gear
  // still pays its one-time credit reward on first use, but discovery must not
  // depend on having already discovered it - Hearth was only reachable from the
  // Gears page, so its row could never appear on its own.

  const gearsSignal = useGearsNavSignal();
  const hasVisitedExplore = useHasVisitedExplore(currentUser?.id ? String(currentUser.id) : undefined);
  useEffect(() => {
    if (section === 'pinned' || !gearsSignal.startHere || gearsSignal.claimableCount > 0 || startHereShownRef.current) {
      return;
    }
    startHereShownRef.current = true;
    if (!claimFirstRunImpression(FirstRunEvents.START_HERE_CHIP_SHOWN, currentUser?.id)) return;
    logEvent({ type: FirstRunEvents.START_HERE_CHIP_SHOWN });
  }, [section, gearsSignal.startHere, gearsSignal.claimableCount, currentUser?.id, logEvent]);
  // Shown only when a modality's endpoint (GET /api/v1/video-models, /music-models, /api/ai/audio-providers) lists a
  // model or provider this user can run, and it opens on that modality's tab, so it never dead-ends.
  const videoModels = useVideoModels();
  const musicModels = useMusicModels();
  const audioProviders = useAudioProviders();
  // Decided once every list has settled, so a fast later answer cannot open Studio on a later tab while Video is usable.
  const studioModality =
    videoModels.isPending || musicModels.isPending || audioProviders.isPending
      ? undefined
      : firstUsableStudioModality({
          video: (videoModels.data?.length ?? 0) > 0,
          music: (musicModels.data?.length ?? 0) > 0,
          speech: (audioProviders.data?.speech.length ?? 0) > 0,
          'sound-effects': (audioProviders.data?.soundEffects.length ?? 0) > 0,
        });

  const closeOnMobile = () => {
    if (isMobile) setOpenSideNav(false);
  };

  const items: NavItem[] = [
    {
      key: 'new-chat',
      priority: 0,
      label: t('sidenav.sessions.new'),
      icon: <NewActionIcon />,
      isActive: location.pathname === '/new',
      onClick: () => {
        closeOnMobile();
        navigate({ to: '/new' });
      },
    },
    ...navWorkspaces.map(surface => ({
      key: surface.id as string,
      priority: 1,
      label: surface.primaryNav?.label ?? surface.label,
      icon: (
        <NavIcon>
          <WorkspaceIcon iconKey={surface.iconKey} sx={{ fontSize: '18px' }} />
        </NavIcon>
      ),
      isActive: isUnderRoutePrefix(location.pathname, surface.routePrefix),
      onClick: () => {
        closeOnMobile();
        navigate({ href: surface.routePrefix });
      },
    })),
    ...(isSpacesEnabled
      ? [
          {
            key: 'spaces',
            priority: 2,
            label: t('sidenav.spaces', 'Spaces'),
            icon: (
              <NavIcon>
                <Diversity3OutlinedIcon sx={{ fontSize: '18px' }} />
              </NavIcon>
            ),
            isActive: location.pathname.startsWith('/spaces'),
            onClick: () => {
              closeOnMobile();
              navigate({ to: '/spaces' });
            },
          },
        ]
      : []),
    ...(bobNavItem
      ? [
          {
            key: 'bob',
            priority: 1,
            label: 'Bob',
            icon: <NavIcon>{BobIcon ? <BobIcon /> : <Diversity3OutlinedIcon sx={{ fontSize: '18px' }} />}</NavIcon>,
            isActive: location.pathname.startsWith('/bob'),
            trailing: bobNavItem.useSidebarTag && (
              <PremiumNavTag useTag={bobNavItem.useSidebarTag} testId="sidenav-nav-bob-tag" />
            ),
            onClick: () => {
              closeOnMobile();
              // `/bob` is a codegen-mounted premium route (no core route file), so it is not in
              // Tanstack's statically-typed route union - same `as never` cast as /tavern below.
              navigate({ to: '/bob' } as never);
            },
          },
        ]
      : []),
    ...(isMeetingsEnabled
      ? [
          {
            key: 'meetings',
            priority: 1,
            label: 'Interactive Meetings',
            icon: (
              <NavIcon>
                <GroupsOutlinedIcon sx={{ fontSize: '18px' }} />
              </NavIcon>
            ),
            isActive: location.pathname.startsWith('/meetings'),
            onClick: () => {
              closeOnMobile();
              // `/meetings` is codegen-mounted too, so the same cast applies.
              navigate({ to: '/meetings' } as never);
            },
          },
        ]
      : []),
    // No Data Lakes sidebar destination: the in-chat Data Lakes toggle is the only entry point,
    // and since #1943 the only surface - the standalone page is retired.
    {
      key: 'files',
      priority: 0,
      label: t('files.manager', 'Files Manager'),
      icon: (
        <NavIcon>
          <FolderSharedIcon sx={{ fontSize: '18px' }} />
        </NavIcon>
      ),
      isActive: fileBrowserOpen,
      onClick: () => {
        closeOnMobile();
        setFileBrowserOpen(true);
      },
    },
    // Overlay-contributed rows go after Files Manager, so they never take the pinned slot (see the
    // split below) and never push a core row out of it.
    ...sidebarNavItems.map(({ item, key }) => {
      const ContributedIcon = item.icon;
      return {
        key,
        label: item.label,
        priority: 3,
        icon: (
          <NavIcon>
            {ContributedIcon ? <ContributedIcon /> : <ExtensionOutlinedIcon sx={{ fontSize: '18px' }} />}
          </NavIcon>
        ),
        isActive: location.pathname === item.path || location.pathname.startsWith(`${item.path}/`),
        trailing: item.useSidebarTag && <PremiumNavTag useTag={item.useSidebarTag} testId={`sidenav-nav-${key}-tag`} />,
        onClick: () => {
          closeOnMobile();
          // Codegen-mounted, so not in Tanstack's statically-typed route union - same cast as /bob.
          navigate({ to: item.path } as never);
        },
      };
    }),
    ...(isLoopsEnabled
      ? [
          {
            key: 'loops',
            priority: 1,
            label: t('loops.title'),
            icon: (
              <NavIcon>
                <AutorenewOutlinedIcon sx={{ fontSize: '18px' }} />
              </NavIcon>
            ),
            isActive: location.pathname === '/loops' || location.pathname.startsWith('/loops/'),
            onClick: () => {
              closeOnMobile();
              navigate({ to: '/loops' });
            },
          },
        ]
      : []),
    {
      key: 'projects',
      priority: 3,
      label: t('projects.projects'),
      // Active only on the overall projects grid, not a specific project screen
      // (/projects/:id), which highlights its own row in the list below instead.
      icon: (
        <NavIcon>
          <HubOutlinedIcon sx={{ fontSize: '18px' }} />
        </NavIcon>
      ),
      isActive: location.pathname === '/projects',
      onClick: () => {
        closeOnMobile();
        navigate({ to: '/projects' });
      },
    },
    ...(studioModality
      ? [
          {
            key: 'studio',
            priority: 1,
            label: t('sidenav.studio', 'Studio'),
            icon: (
              <NavIcon>
                <PermMediaOutlinedIcon sx={{ fontSize: '18px' }} />
              </NavIcon>
            ),
            isActive: location.pathname.startsWith('/studio/'),
            onClick: () => {
              closeOnMobile();
              navigate({ to: '/studio/$modality', params: { modality: studioModality } });
            },
          },
        ]
      : []),
    {
      // Everything the user made or published, live pages first. It took over Live Artifacts, the
      // product's lead-gen surface, so it keeps that row's top priority rather than folding into More.
      key: 'artifacts',
      priority: 0,
      label: t('sidenav.artifacts', 'Artifacts'),
      icon: (
        <NavIcon>
          <WidgetsOutlinedIcon sx={{ fontSize: '18px' }} />
        </NavIcon>
      ),
      isActive: location.pathname === '/artifacts' || location.pathname.startsWith('/artifacts/'),
      onClick: () => {
        closeOnMobile();
        navigate({ to: '/artifacts' });
      },
    },
    ...(exploreEnabled
      ? [
          {
            // Other people's listed pages. Directly under Artifacts and never folded, so the gallery is found.
            key: 'explore',
            priority: 0,
            label: t('sidenav.explore', 'Explore'),
            icon: (
              <NavIcon>
                <ExploreOutlinedIcon sx={{ fontSize: '18px' }} />
              </NavIcon>
            ),
            isActive: location.pathname === '/explore' || location.pathname.startsWith('/explore/'),
            // Until the first visit, which the /explore route records.
            trailing: hasVisitedExplore ? undefined : (
              <Chip
                size="sm"
                variant="soft"
                color="neutral"
                data-testid="sidenav-explore-new"
                sx={{ ...navTagSx, ...inviteTagSx(theme) }}
              >
                {t('sidenav.exploreNew', 'NEW')}
              </Chip>
            ),
            onClick: () => {
              closeOnMobile();
              navigate({ to: '/explore' });
            },
          },
        ]
      : []),
    ...(callableFunctionsEnabled
      ? [
          {
            // The user's own callable functions and those shared with them.
            key: 'functions',
            priority: 4,
            label: t('sidenav.functions', 'Functions'),
            icon: (
              <NavIcon>
                <FunctionsIcon sx={{ fontSize: '18px' }} />
              </NavIcon>
            ),
            isActive: location.pathname === '/functions' || location.pathname.startsWith('/functions/'),
            onClick: () => {
              closeOnMobile();
              navigate({ to: '/functions' });
            },
          },
        ]
      : []),
    ...(isAgentsEnabled
      ? [
          {
            key: 'agents',
            priority: 2,
            label: t('agents.title'),
            icon: (
              <NavIcon>
                <SmartToyOutlinedIcon sx={{ fontSize: '18px' }} />
              </NavIcon>
            ),
            // Active only on the overall agents grid, not a specific agent screen (/agents/:id),
            // which highlights its own row in the list below instead.
            isActive: location.pathname === '/agents',
            onClick: () => {
              closeOnMobile();
              navigate({ to: '/agents' });
            },
          },
        ]
      : []),
    {
      // A discovery surface, so it sits in the nav rather than behind Profile -> Skills.
      key: 'skill-market',
      priority: 2,
      label: t('sidenav.skillMarket', 'Skill Market'),
      icon: (
        <NavIcon>
          <StorefrontOutlinedIcon sx={{ fontSize: '18px' }} />
        </NavIcon>
      ),
      isActive: location.pathname.startsWith('/skills/market'),
      onClick: () => {
        closeOnMobile();
        navigate({ to: '/skills/market' });
      },
    },
    ...(isTavernEnabled
      ? [
          {
            key: 'tavern',
            priority: 3,
            label: 'Tavern',
            icon: (
              <NavIcon>
                <CastleOutlinedIcon sx={{ fontSize: '18px' }} />
              </NavIcon>
            ),
            isActive: location.pathname === '/tavern',
            onClick: () => {
              closeOnMobile();
              // `/tavern` is a codegen-mounted premium route (no core route file), so it
              // is not in Tanstack's statically-typed route union - same `as never` cast
              // as the /hud?tab=tavern redirect in routes/hud/index.tsx.
              navigate({ to: '/tavern' } as never);
            },
          },
        ]
      : []),
    {
      // Permanent: the discovery surface for what the app can do, and where rewards are claimed.
      // Also the only nav-level way into the Help Center, which it links out to -
      // the rail no longer carries a row of its own.
      key: 'gears',
      priority: 0,
      label: t('sidenav.gears', 'Gears'),
      icon: (
        <NavIcon>
          <SettingsOutlinedIcon sx={{ fontSize: '18px' }} />
        </NavIcon>
      ),
      isActive: location.pathname === '/gears',
      // One tag at a time: a waiting reward outranks the nudge to explore, and the
      // row is too narrow to carry both.
      trailing:
        gearsSignal.claimableCount > 0 ? (
          <Chip
            size="sm"
            variant="soft"
            color="success"
            data-testid="sidenav-gears-rewards"
            sx={{
              ...navTagSx,
              // The Gears page's claimable chip, so the two read as one signal.
              color: rewardGreen(theme).ink,
              backgroundColor: rewardGreen(theme).fill,
              border: `1px solid ${rewardGreen(theme).stroke}`,
            }}
          >
            {t('sidenav.gearsClaim', 'Claim {{count}}', { count: gearsSignal.claimableCount })}
          </Chip>
        ) : gearsSignal.startHere ? (
          <Chip
            size="sm"
            variant="soft"
            color="neutral"
            data-testid="sidenav-gears-start-here"
            sx={{
              ...navTagSx,
              ...inviteTagSx(theme),
            }}
          >
            {gearsSignal.startHereCredits > 0
              ? t('sidenav.gearsStartHereCredits', {
                  count: gearsSignal.startHereCredits,
                  credits: gearsSignal.startHereCredits.toLocaleString(i18n.language),
                  defaultValue: 'Start here, +{{credits}} credits',
                  defaultValue_one: 'Start here, +{{credits}} credit',
                  defaultValue_other: 'Start here, +{{credits}} credits',
                })
              : t('sidenav.gearsStartHere', 'Start here')}
          </Chip>
        ) : undefined,
      onClick: () => {
        if (gearsSignal.startHere && gearsSignal.claimableCount === 0) {
          logEvent({ type: FirstRunEvents.START_HERE_CHIP_CLICKED });
        }
        closeOnMobile();
        navigate({ to: '/gears' });
      },
    },
  ];

  // Pinned vs scroll split for the unified-scroll sidebar: the first two items stay
  // pinned at the top. items[0] is always New Chat; items[1] is the first core row
  // present for this user - one of the conditional rows above Files Manager, each
  // elided when absent, else Files Manager itself, which is always present.
  // Overlay-contributed rows sit after Files Manager, so they can never be items[1].
  // The split is purely positional, so it holds regardless of which entries are present.
  const pinnedItems = items.slice(0, PINNED_COUNT);
  const restItems = items.slice(PINNED_COUNT);
  // Counted after gating, so a user who sees fewer rows keeps them all rather than losing some
  // to a fixed More list. The fold always takes at least two rows: More never replaces just one.
  const keepCount = MAX_NAV_ROWS - 1 - PINNED_COUNT;
  const foldedKeys = new Set(
    items.length > MAX_NAV_ROWS
      ? [...restItems]
          .sort((a, b) => a.priority - b.priority)
          .slice(keepCount)
          .map(item => item.key)
      : []
  );
  const moreItems = restItems.filter(item => foldedKeys.has(item.key));
  const scrollItems = restItems.filter(item => !foldedKeys.has(item.key));
  const shownItems =
    section === 'pinned' ? pinnedItems : section === 'scroll' ? scrollItems : [...pinnedItems, ...scrollItems];
  const showMore = section !== 'pinned' && moreItems.length > 0;
  const moreActive = moreItems.some(item => item.isActive);

  return (
    <SidenavNavStack>
      {shownItems.map(item => (
        <Fragment key={item.key}>
          {item.dividerAbove && <Divider sx={{ my: '4px', opacity: 0.6 }} />}
          <SidenavNavRow
            data-testid={`sidenav-nav-${item.key}`}
            icon={item.icon}
            label={item.label}
            active={item.isActive}
            trailing={item.trailing}
            onClick={item.onClick}
          />
        </Fragment>
      ))}
      {showMore && (
        <Dropdown open={moreOpen} onOpenChange={(_, open) => setMoreOpen(open)}>
          <MenuButton
            slots={{ root: Box }}
            slotProps={{
              root: {
                'data-testid': 'sidenav-nav-more',
                role: 'button',
                tabIndex: 0,
                'aria-current': moreActive ? 'page' : undefined,
                sx: navRowSx(theme, moreActive),
              },
            }}
          >
            <NavIcon>
              <FormatListBulletedIcon sx={{ fontSize: '18px' }} />
            </NavIcon>
            <Typography level="body-sm" sx={navLabelSx} noWrap>
              {t('common.more', 'More')}
            </Typography>
            <ChevronLeftIcon
              sx={{
                ml: 'auto',
                fontSize: '18px',
                color: 'text.tertiary',
                transition: 'transform 0.2s ease',
                transform: moreOpen ? 'rotate(0deg)' : 'rotate(180deg)',
              }}
            />
          </MenuButton>
          <Menu
            // On phones the sidebar spans the viewport, so a right-side menu opens off-screen;
            // drop it below the row there instead, flipping above when the row sits low.
            placement={isMobile ? 'bottom-start' : 'right-start'}
            modifiers={[
              { name: 'offset', options: { offset: isMobile ? [0, 4] : [0, 18] } },
              { name: 'flip', options: { padding: 8 } },
              { name: 'preventOverflow', options: { padding: 8 } },
            ]}
            sx={menuTheme => ({
              ...menuSurfaceSx(menuTheme, '12px'),
              ...menuItemListSx(menuTheme, { gap: '2px', radius: '12px' }),
              minWidth: 220,
              // Half the viewport less the row and gaps, so the roomier flip side always fits; past that, scroll.
              ...(isMobile && { maxHeight: 'calc(50dvh - 32px)' }),
              // Portals to body, so it has to clear the sidebar's own floating layers.
              zIndex: 10001,
            })}
          >
            {moreItems.map(item => (
              <MenuItem
                key={item.key}
                data-testid={`sidenav-more-${item.key}`}
                selected={item.isActive}
                onClick={item.onClick}
                sx={menuTheme => menuRowSx(menuTheme)}
              >
                {item.icon}
                <Typography level="body-sm" sx={navLabelSx} noWrap>
                  {item.label}
                </Typography>
              </MenuItem>
            ))}
          </Menu>
        </Dropdown>
      )}
    </SidenavNavStack>
  );
};

export default SidenavNav;
