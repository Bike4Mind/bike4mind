import { useModalTrigger } from '@client/app/contexts/ModalTriggerContext';
import { useAppVersion } from '@client/app/hooks/useAppVersion';
import { openExternalLinkByKey } from '@client/app/utils/externalLinks';
import { useLogoTargetWorkspace } from '@client/app/hooks/data/workspaceAccess';
import { useTheme } from '@mui/joy/styles';
import { gray } from '@client/app/utils/themes/colors';
import CloseIcon from '@mui/icons-material/Close';
import FirstPageIcon from '@mui/icons-material/FirstPage';
import KeyboardTabIcon from '@mui/icons-material/KeyboardTab';
import NewspaperIcon from '@mui/icons-material/Newspaper';
import MailOutlineIcon from '@mui/icons-material/MailOutline';
import InboxBadge, { useInboxHasUnread } from '@client/app/components/inbox/Badge';
import { InboxTabList } from '@client/app/components/inbox/InboxTabs';
import { useInbox } from '@client/app/contexts/InboxContext';
import { AspectRatio, Box, IconButton, Tooltip } from '@mui/joy';
import { useIsTablet } from '@client/app/hooks/useIsMobile';
import { useTranslation } from 'react-i18next';
import { useNavigate } from '@tanstack/react-router';
import { useNotebookLayout } from '..';
import { useShallow } from 'zustand/react/shallow';
import useGetLogo from '@client/app/hooks/useGetLogo';

const SideNavHeader = () => {
  const theme = useTheme();
  const { t } = useTranslation();
  const [openSideNav, setOpenSideNav] = useNotebookLayout(useShallow(s => [s.openSideNav, s.setOpenSideNav]));
  // Below `md` the sidebar is an overlay, so show a close (X) affordance
  // rather than the desktop collapse arrow.
  const isTablet = useIsTablet();
  const { triggerModalByTag } = useModalTrigger();
  const appVersion = useAppVersion();
  const navigate = useNavigate();
  // A contributed workspace may claim the logo; it opens that workspace for anyone who can see it.
  const logoTarget = useLogoTargetWorkspace();
  const hasUnreadInbox = useInboxHasUnread();
  const setInboxOpen = useInbox(s => s.setOpen);
  const setInboxIndex = useInbox(s => s.setInboxIndex);
  const inboxLabel = hasUnreadInbox ? t('inbox.title_unread', 'Inbox, unread items') : t('inbox.title', 'Inbox');

  const handleLogoClick = () => {
    if (logoTarget) {
      navigate({ href: logoTarget.routePrefix });
    } else {
      openExternalLinkByKey('website');
    }
  };

  // Use custom logo if available, otherwise fallback to theme logo
  const logoSrc = useGetLogo();

  return (
    <Box
      className="notebook-sidenav-header-container"
      sx={theme => ({
        borderBottom: `1px solid ${theme.palette.mode === 'dark' ? gray[800] : gray[200]}`,
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        // Pinned rather than derived from the logo box: the docked chat header
        // and the mission-deck header line up against this number.
        height: '56px',
        boxSizing: 'border-box',
        p: '10px',
      })}
    >
      <AspectRatio className="notebook-sidenav-header-logo-container" ratio={1} sx={{ width: 32, height: 32 }}>
        <Tooltip
          title={`${theme.branding.name} v${appVersion.data?.version} - ${logoTarget ? `Go to ${logoTarget.primaryNav?.label ?? logoTarget.label}` : 'Click to visit website'}`}
        >
          <Box
            className="notebook-sidenav-header-logo"
            component="div"
            onClick={handleLogoClick}
            sx={{
              cursor: 'pointer',
              width: '100%',
              height: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <img
              src={logoSrc}
              alt={`${theme.branding.name} logo`}
              loading="eager"
              style={{ objectFit: 'contain', width: '100%', height: '100%' }}
            />
          </Box>
        </Tooltip>
      </AspectRatio>
      <Box className="notebook-sidenav-header-actions" display="flex" gap="10px">
        <Tooltip title={t('inbox.title', 'Inbox')}>
          <IconButton
            aria-label={inboxLabel}
            data-testid="sidenav-header-inbox-btn"
            className="notebook-sidenav-header-inbox-button"
            sx={{ width: '36px', height: '36px', borderRadius: '8px' }}
            variant={'outlined'}
            color={'neutral'}
            onClick={() => {
              // The bell is about messages, so it always opens on Messages, not wherever the inbox was left.
              setInboxIndex(InboxTabList.Messages);
              setInboxOpen(true);
            }}
          >
            <InboxBadge>
              <MailOutlineIcon sx={{ fontSize: '18px' }} />
            </InboxBadge>
          </IconButton>
        </Tooltip>

        <Tooltip title={t('whatsNew')}>
          <IconButton
            aria-label={t('whatsNew')}
            className="notebook-sidenav-header-whatsnew-button"
            sx={{ width: '36px', height: '36px', borderRadius: '8px' }}
            variant={'outlined'}
            color={'neutral'}
            onClick={() => triggerModalByTag('whats-new', 'WhatsNewSlider')}
          >
            <NewspaperIcon sx={{ fontSize: '18px' }} width={'24px'} height={'24px'} />
          </IconButton>
        </Tooltip>

        <Tooltip title="Collapse Sidebar">
          <IconButton
            aria-label={t('a11y.collapse_sidebar', 'Collapse sidebar')}
            className="notebook-sidenav-header-toggle-button"
            sx={{ width: '36px', height: '36px', borderRadius: '8px' }}
            variant={'outlined'}
            color={'neutral'}
            onClick={() => {
              if (openSideNav) {
                setOpenSideNav(false);
              } else {
                setOpenSideNav(true);
              }
            }}
          >
            {openSideNav ? (
              isTablet ? (
                <CloseIcon sx={{ fontSize: '18px' }} width="24px" height="24px" />
              ) : (
                <FirstPageIcon sx={{ fontSize: '18px' }} width={'24px'} height={'24px'} />
              )
            ) : (
              <KeyboardTabIcon sx={{ fontSize: '18px' }} width={'24px'} height={'24px'} />
            )}
          </IconButton>
        </Tooltip>
      </Box>
    </Box>
  );
};

export default SideNavHeader;
