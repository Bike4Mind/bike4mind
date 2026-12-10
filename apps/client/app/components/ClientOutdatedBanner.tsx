'use client';

import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import RefreshRounded from '@mui/icons-material/RefreshRounded';
import { reloadKeepingTemporaryChat } from '@client/app/utils/reloadKeepingTemporaryChat';
import { useClientOutdatedStore } from '@client/app/stores/useClientOutdatedStore';
import { useTemporaryChatPillAnchor } from '@client/app/stores/useTemporaryChatPillAnchor';
import { PRIMARY_GLASS_BORDER, primaryGlassFill } from '@client/app/components/common/primaryGlass';

/**
 * Shown once an API response reports a deploy this page load predates. Deliberately persistent and
 * not dismissible: the tab's bundle no longer matches the server, so the only useful action is a
 * reload.
 */
export const ClientOutdatedBanner = () => {
  const outdated = useClientOutdatedStore(state => state.outdated);
  // A started temporary chat holds the top bar's centre with its pill; drop below it instead of covering it.
  const pillAnchor = useTemporaryChatPillAnchor(state => state.anchor);

  if (!outdated) return null;

  // A Box, not Alert: spacing and glass styling are pinned to the marketing-site announcement pill.
  return (
    <Box
      // Joy's Alert defaulted to role="alert". A polite status region mounted already holding its
      // text is not reliably announced, so keep the assertive role the banner always had.
      role="alert"
      data-testid="client-outdated-banner"
      sx={theme => ({
        position: 'fixed',
        top: pillAnchor ? pillAnchor.bottom + 8 : 12,
        left: pillAnchor ? pillAnchor.centerX : '50%',
        transform: 'translateX(-50%)',
        zIndex: 10000,
        width: '100%',
        // Sized to the current label; recheck if the copy changes.
        maxWidth: 263,
        display: 'flex',
        alignItems: 'center',
        py: 0.5,
        pl: 1.5,
        // Puts the Reload button as far from the right edge as from the top and bottom: 6px, from the
        // 40px height around its 28px, less the 1px border.
        pr: '5px',
        minHeight: 40,
        borderRadius: '12px',
        border: `1px solid ${PRIMARY_GLASS_BORDER}`,
        bgcolor: primaryGlassFill(),
        backdropFilter: 'blur(16px)',
        color: 'text.primary',
        [theme.getColorSchemeSelector('dark')]: { color: 'common.white' },
        fontSize: 'sm',
      })}
    >
      <RefreshRounded sx={{ fontSize: 16, color: 'inherit', mr: 0.5 }} />
      <Box component="span" sx={{ flexGrow: 1, fontWeight: 'lg' }}>
        New version available
      </Box>
      <Button
        size="sm"
        color="primary"
        variant="solid"
        data-testid="client-outdated-reload-btn"
        onClick={reloadKeepingTemporaryChat}
        sx={{ ml: 1.5, borderRadius: '8px', flexShrink: 0 }}
      >
        Reload
      </Button>
    </Box>
  );
};
