import { createPortal } from 'react-dom';
import Sheet from '@mui/joy/Sheet';
import IconButton from '@mui/joy/IconButton';
import Box from '@mui/joy/Box';
import MenuIcon from '@mui/icons-material/Menu';
import MapsUgcOutlinedIcon from '@mui/icons-material/MapsUgcOutlined';
import { useNotebookLayout } from './index';
import { useShallow } from 'zustand/react/shallow';
import { useTheme } from '@mui/joy';
import { useSessions } from '@client/app/contexts/SessionsContext';
import { useRouter, useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { gray } from '@client/app/utils/themes/colors';
import SessionOwnerBadge from '@client/app/components/Session/SessionOwnerBadge';
import Typography from '@mui/joy/Typography';
import { useMobileHeaderStore } from '@client/app/hooks/useMobileHeader';
import { gearsMenuDot, useGearsNavSignal } from '@client/app/hooks/useVisibleGears';
import { inviteBlue, rewardGreen } from '@client/app/components/common/gearRewardStyles';
import { SessionHandoffButton } from '@client/app/components/Session/SessionHandoff';
import { coachTopBar } from '@client/app/components/tutorial/coachCover';
import TemporaryChatMarker from '@client/app/components/Session/TemporaryChatMarker';
import { isUserTemporaryChat } from '@client/app/components/Session/TemporaryChatPill';
import ChatSettingsMenu from '@client/app/components/Session/ChatSettingsMenu';
import TemporaryChatToggle from '@client/app/components/Session/TemporaryChatToggle';

const NotebookHeader = () => {
  const [openSideNav, setOpenSideNav] = useNotebookLayout(useShallow(s => [s.openSideNav, s.setOpenSideNav]));
  const theme = useTheme();
  const mode = theme.palette.mode;
  const { currentSession: headerSession } = useSessions();
  const router = useRouter();
  const navigate = useNavigate();
  const isNotebookPage = router.state.location.pathname.startsWith('/notebooks/');
  const { t } = useTranslation();
  const pageTitle = useMobileHeaderStore(s => s.title);
  const pageAction = useMobileHeaderStore(s => s.action);
  // The phone's sidenav is behind this button, so the tag on its Gears row is
  // unseen until the menu is opened; a dot stands in for it.
  const menuDot = gearsMenuDot(useGearsNavSignal());

  return (
    <>
      <Sheet
        component="header"
        className="notebook-header-container"
        {...coachTopBar}
        sx={{
          display: { xs: 'flex', sm: 'none' },
          alignItems: 'center',
          position: 'fixed',
          top: 0,
          width: '100vw',
          height: 'var(--notebook-header-height)',
          zIndex: 'var(--joy-zIndex-appBar, 1)',
          padding: '12px 16px',
          gap: 1,
          borderBottom: `1px solid ${mode === 'dark' ? gray[800] : gray[200]}`,
          boxShadow: mode === 'dark' ? '0px 4px 10px 0px #0E12141A' : '0px 2px 10px 0px #0F131505',
          backgroundColor: theme => theme.palette.background.surface2,
          // Every button in the bar carries an 18px icon, a step under Joy's 20px for size sm.
          '& .MuiIconButton-root': { '--Icon-fontSize': '18px' },
        }}
      >
        <IconButton
          className="notebook-header-menu-button"
          data-testid="notebook-header-menu-btn"
          aria-label={openSideNav ? 'Close menu' : 'Open menu'}
          aria-expanded={openSideNav}
          variant="outlined"
          color="neutral"
          size="sm"
          onClick={() => {
            setOpenSideNav(!openSideNav);
          }}
          sx={{ position: 'relative' }}
        >
          <MenuIcon />
          {menuDot && (
            <Box
              component="span"
              aria-hidden
              data-testid={`mobile-header-menu-dot-${menuDot}`}
              sx={theme => ({
                position: 'absolute',
                top: '-4px',
                right: '-4px',
                width: '10px',
                height: '10px',
                borderRadius: '50%',
                // Each in its tag's ink: the reward's green, Start here's blue.
                backgroundColor: menuDot === 'claim' ? rewardGreen(theme).ink : inviteBlue(theme).ink,
              })}
            />
          )}
        </IconButton>
        {isNotebookPage && headerSession ? (
          <Box
            className="notebook-header-session-container"
            sx={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              width: '100%',
              ml: 'auto',
              gap: '20px',
              position: 'relative',
            }}
          >
            {/* No chat title: it rarely fits beside the buttons, and its actions are on the chat's row
              in the sidebar. The owner badge stays, so a shared chat still says whose it is. */}
            <Box
              className="notebook-header-session-item"
              sx={{ display: 'flex', alignItems: 'center', flex: 1, minWidth: 0 }}
            >
              <SessionOwnerBadge session={headerSession} variant="compact" />
            </Box>

            {/* Icon Buttons */}
            <Box
              className="notebook-header-buttons-container"
              sx={{ display: 'flex', alignItems: 'center', gap: 2, flexShrink: 0 }}
            >
              {!isUserTemporaryChat(headerSession) && (
                <SessionHandoffButton compact key={headerSession.id} sessionId={headerSession.id} />
              )}
              <ChatSettingsMenu compact />

              {/* New Note Button */}
              <IconButton
                aria-label={t('newChat', 'New chat')}
                className="notebook-header-new-note-button"
                onClick={() => {
                  setOpenSideNav(false);
                  navigate({ to: '/new' });
                }}
                variant="solid"
                color="primary"
                size="sm"
              >
                <MapsUgcOutlinedIcon />
              </IconButton>
            </Box>
          </Box>
        ) : pageTitle ? (
          <>
            {/* Centred on the header, not on the space left by the menu button: the
              right slot is as wide as that button even when empty. */}
            <Typography
              data-testid="mobile-header-title"
              noWrap
              sx={{
                flex: 1,
                minWidth: 0,
                textAlign: 'center',
                fontSize: '16px',
                fontWeight: 500,
                color: 'text.primary',
              }}
            >
              {pageTitle}
            </Typography>
            <Box sx={{ display: 'flex', justifyContent: 'flex-end', minWidth: '32px' }}>{pageAction}</Box>
          </>
        ) : (
          // A new chat: the Temporary chat button sits opposite the menu button (it renders nothing elsewhere).
          <Box sx={{ ml: 'auto', display: 'flex' }}>
            <TemporaryChatToggle />
          </Box>
        )}
      </Sheet>
      {/* Hangs 8px under the bar, over the top of the chat, so it moves nothing below it. Portalled to the
          body: nested in the app layout, Chrome does not blur the chat behind its glass. */}
      {isNotebookPage &&
        createPortal(
          <Box
            sx={{
              display: { xs: 'flex', sm: 'none' },
              position: 'fixed',
              top: 'calc(var(--notebook-header-height) + 8px)',
              left: '50%',
              transform: 'translateX(-50%)',
              zIndex: 'var(--joy-zIndex-appBar, 1)',
            }}
          >
            <TemporaryChatMarker />
          </Box>,
          document.body
        )}
    </>
  );
};

export default NotebookHeader;
