import React, { useEffect, useState } from 'react';
import {
  Box,
  Button,
  Dropdown,
  IconButton,
  Chip,
  Menu,
  MenuButton,
  MenuItem,
  Modal,
  ModalClose,
  ModalDialog,
  Skeleton,
  Typography,
} from '@mui/joy';
import FlagOutlinedIcon from '@mui/icons-material/FlagOutlined';
import LinkIcon from '@mui/icons-material/Link';
import MoreHorizIcon from '@mui/icons-material/MoreHoriz';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import PersonOutlineIcon from '@mui/icons-material/PersonOutline';
import { useNavigate } from '@tanstack/react-router';
import type { ExploreItem, ExplorePublisher } from '@bike4mind/common';
import { PUBLISH_ACCESS_META } from '@client/app/components/common/PublishAccessBadge';
import { formatRelativeDate } from '@client/app/components/artifacts/library/artifactLibraryFormat';
import { api } from '@client/app/contexts/ApiContext';
import { useIsMobile } from '@client/app/hooks/useIsMobile';
import { copyTextWithToast } from '@client/app/utils/copyToClipboard';
import { ExplorePublisherAvatar, NEW_TAB_LINK } from './ExploreCard';
import { followedLinkHandlers } from './followedLinkHandlers';
import { formatCompactCount, publisherName } from './exploreFormat';
import { useExploreVisitor } from './exploreVisitor';
import { ReactionBar } from './ReactionBar';
import type { TrackPageOpened } from './useExploreTracking';

/**
 * The framed document is our own `/p/` wrapper; the author's code runs one frame deeper on its own
 * origin, and that inner frame needs `allow-same-origin` on this one to load.
 */
export const QUICK_LOOK_SANDBOX =
  'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-modals';

/** The person a byline's profile belongs to: the user, or the author behind an organization's page. */
function profileUserId(publisher: ExplorePublisher): string | undefined {
  return publisher.type === 'user' ? publisher.id : publisher.author?.id;
}

function QuickLookMenu({ item }: { item: ExploreItem }) {
  const navigate = useNavigate();
  // Profiles need an account.
  const signedOut = useExploreVisitor() !== null;
  const profileId = signedOut ? undefined : profileUserId(item.publisher);
  return (
    <Dropdown>
      <MenuButton
        slots={{ root: IconButton }}
        slotProps={{ root: { variant: 'plain', color: 'neutral', size: 'sm' } }}
        aria-label="More actions"
        data-testid="explore-quicklook-more-btn"
      >
        <MoreHorizIcon />
      </MenuButton>
      <Menu
        placement="bottom-end"
        size="sm"
        // The menu is portalled, but React still bubbles its keys to the Modal: Esc must close the menu only.
        onKeyDown={event => {
          if (event.key === 'Escape') event.stopPropagation();
        }}
        sx={{ zIndex: 'var(--joy-zIndex-modal)' }}
      >
        <MenuItem
          onClick={() => void copyTextWithToast(new URL(item.url, window.location.origin).href, 'Link copied')}
          data-testid="explore-quicklook-copy-link-btn"
        >
          <LinkIcon />
          Copy link
        </MenuItem>
        {profileId && (
          <MenuItem
            onClick={() => void navigate({ to: '/profile/$id', params: { id: profileId } })}
            data-testid="explore-quicklook-profile-btn"
          >
            <PersonOutlineIcon />
            View profile
          </MenuItem>
        )}
        <MenuItem
          color="danger"
          onClick={() => void navigate({ to: '/report/$id', params: { id: item.publicId } })}
          data-testid="explore-quicklook-report-btn"
        >
          <FlagOutlinedIcon />
          Report page
        </MenuItem>
      </Menu>
    </Dropdown>
  );
}

/** Tells a member the page is for the team before they pass its link on. */
function TeamChip() {
  const { label, Icon } = PUBLISH_ACCESS_META.organization;
  return (
    <Chip
      size="sm"
      variant="soft"
      color="neutral"
      startDecorator={<Icon sx={{ fontSize: '1rem' }} />}
      aria-label={label}
      data-testid="explore-quicklook-access"
      sx={{ flex: 'none' }}
    >
      <Box component="span" sx={{ display: { xs: 'none', sm: 'inline' } }}>
        {label}
      </Box>
    </Chip>
  );
}

type QuickLookHeaderProps = { item: ExploreItem; teamOnly: boolean; onPageOpened?: TrackPageOpened };

function QuickLookHeader({ item, teamOnly, onPageOpened }: QuickLookHeaderProps) {
  return (
    <Box
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 1.25,
        px: 2,
        py: 1.25,
        borderBottom: '1px solid',
        borderColor: 'divider',
        minWidth: 0,
      }}
    >
      <ExplorePublisherAvatar publisher={item.publisher} size="1.875rem" />
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography level="title-md" fontWeight="xl" noWrap data-testid="explore-quicklook-title">
          {item.title}
        </Typography>
        <Typography level="body-xs" textColor="text.tertiary" noWrap>
          {`${publisherName(item.publisher)} \u00b7 published ${formatRelativeDate(item.publishedAt)} \u00b7 ${formatCompactCount(item.viewCount)} views`}
        </Typography>
      </Box>
      {teamOnly && <TeamChip />}
      <Button
        component="a"
        href={item.url}
        {...NEW_TAB_LINK}
        {...followedLinkHandlers(() => onPageOpened?.(item, 'quick_look'))}
        size="sm"
        aria-label="Open page"
        endDecorator={<OpenInNewIcon />}
        data-testid="explore-quicklook-open-btn"
        sx={{ flex: 'none', '--Button-gap': { xs: 0, sm: '0.5rem' } }}
      >
        <Box component="span" sx={{ display: { xs: 'none', sm: 'inline' } }}>
          Open page
        </Box>
      </Button>
      <QuickLookMenu item={item} />
      <ModalClose aria-label="Close" data-testid="explore-quicklook-close-btn" sx={{ position: 'static' }} />
    </Box>
  );
}

/**
 * Gets a team member past the passphrase before the page is framed: the prompt can only do that in its own
 * tab. Settles even when refused, so the frame then shows the prompt's own explanation.
 */
function useTeamAccess(item: ExploreItem): boolean {
  const [settledId, setSettledId] = useState<string | null>(null);
  const { publicId, url, passphraseProtected } = item;
  useEffect(() => {
    if (!passphraseProtected) return;
    let current = true;
    const settle = () => {
      if (current) setSettledId(publicId);
    };
    api.post('/api/publish/gate/owner', { path: url }).then(settle, settle);
    return () => {
      current = false;
    };
  }, [publicId, url, passphraseProtected]);
  return !passphraseProtected || settledId === publicId;
}

function QuickLookFrame({ item }: { item: ExploreItem }) {
  const ready = useTeamAccess(item);
  // Keyed by page, so stepping to the next one shows the skeleton again until it loads.
  const [loadedId, setLoadedId] = useState<string | null>(null);
  const loaded = loadedId === item.publicId;
  return (
    <Box sx={{ position: 'relative', flex: 1, minHeight: 0, bgcolor: 'background.surface2' }}>
      {!loaded && (
        <Skeleton
          variant="rectangular"
          sx={{ position: 'absolute', inset: 0 }}
          data-testid="explore-quicklook-skeleton"
        />
      )}
      {ready && (
        <Box
          component="iframe"
          key={item.publicId}
          src={item.url}
          title={item.title}
          sandbox={QUICK_LOOK_SANDBOX}
          onLoad={() => setLoadedId(item.publicId)}
          data-testid="explore-quicklook-frame"
          sx={{ position: 'absolute', inset: 0, width: '100%', height: '100%', border: 0 }}
        />
      )}
    </Box>
  );
}

function QuickLookFooter({ item }: { item: ExploreItem }) {
  return (
    <Box
      sx={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: 1.5,
        px: 2,
        py: 1.25,
        borderTop: '1px solid',
        borderColor: 'divider',
      }}
    >
      <Typography level="body-sm" fontWeight="lg">
        How was it?
      </Typography>
      <ReactionBar item={item} />
      {item.tags.length > 0 && (
        <Typography level="body-xs" textColor="text.tertiary" sx={{ ml: 'auto' }} data-testid="explore-quicklook-tags">
          {item.tags.map(tag => `#${tag}`).join(' ')}
        </Typography>
      )}
    </Box>
  );
}

export type ExploreQuickLookProps = {
  items: ExploreItem[];
  /** The list holds the viewer's team's pages, not public ones. */
  teamOnly?: boolean;
  /** Index of the open page in `items`, or null when closed. */
  index: number | null;
  onIndexChange: (index: number) => void;
  onClose: () => void;
  onPageOpened?: TrackPageOpened;
};

/** A page previewed in place, with Left/Right stepping through the loaded list (stopping at its ends). */
export function ExploreQuickLook({
  items,
  teamOnly = false,
  index,
  onIndexChange,
  onClose,
  onPageOpened,
}: ExploreQuickLookProps) {
  const isMobile = useIsMobile();
  const item = index === null ? undefined : items[index];

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (index === null || event.defaultPrevented) return;
    if (event.target instanceof HTMLElement && event.target.closest('[role="menu"]')) return;
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    const next = index + step;
    if (step === 0 || next < 0 || next >= items.length) return;
    event.preventDefault();
    onIndexChange(next);
  };

  return (
    // Focus goes back to the card that opened it; the page does that, since the opener can scroll away.
    <Modal open={Boolean(item)} onClose={onClose} disableRestoreFocus>
      <ModalDialog
        layout={isMobile ? 'fullscreen' : 'center'}
        aria-label={item ? `Quick look: ${item.title}` : undefined}
        onKeyDown={onKeyDown}
        data-testid="explore-quicklook"
        sx={{
          p: 0,
          gap: 0,
          overflow: 'hidden',
          // 2rem of scrim around the dialog on every side.
          ...(!isMobile && {
            width: 'min(67.5rem, calc(100vw - 4rem))',
            height: 'min(45rem, calc(100dvh - 4rem))',
            maxWidth: 'none',
            maxHeight: 'none',
            borderRadius: '1rem',
          }),
        }}
      >
        {item && (
          <>
            <QuickLookHeader item={item} teamOnly={teamOnly} onPageOpened={onPageOpened} />
            <QuickLookFrame item={item} />
            <QuickLookFooter item={item} />
          </>
        )}
      </ModalDialog>
    </Modal>
  );
}

export default ExploreQuickLook;
