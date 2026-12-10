import React from 'react';
import IconButton from '@mui/joy/IconButton';
import Tooltip from '@mui/joy/Tooltip';
import HistoryToggleOffOutlinedIcon from '@mui/icons-material/HistoryToggleOffOutlined';
import { useTemporaryChat } from '@client/app/stores/useTemporaryChat';
import { useTemporaryChatAvailable } from '@client/app/hooks/useTemporaryChatLifecycle';
import { toolbarIconSx } from '@client/app/components/Session/toolbarIconSx';
import { PRIMARY_GLASS_BORDER, primaryGlassFill } from '@client/app/components/common/primaryGlass';

/**
 * The Temporary chat button in the new-chat header (SessionTop on desktop, NotebookHeader on phones).
 * Off it looks like the composer's other buttons; on it wears the primary glass of the update pill, since a
 * solid blue fill means an action here. The reset that turns it off is useTemporaryChatLifecycle's.
 */
const TemporaryChatToggle: React.FC = () => {
  const available = useTemporaryChatAvailable();
  const enabled = useTemporaryChat(s => s.enabled);
  const setEnabled = useTemporaryChat(s => s.setEnabled);

  if (!available) return null;

  return (
    <Tooltip title={enabled ? 'Turn off temporary chat' : 'Turn on temporary chat'} disableInteractive>
      <IconButton
        variant="outlined"
        color="neutral"
        size="sm"
        aria-label="Temporary chat"
        aria-pressed={enabled}
        data-testid="temporary-chat-toggle-btn"
        onClick={() => setEnabled(!enabled)}
        sx={theme => ({
          width: '32px',
          height: '32px',
          minWidth: '32px',
          minHeight: '32px',
          borderRadius: '6px',
          '--Icon-fontSize': '20px',
          // Switching on and off eases the glass in and out rather than swapping it.
          transition: 'background-color 280ms ease, border-color 280ms ease',
          '& svg': { transition: 'color 280ms ease' },
          '@media (prefers-reduced-motion: reduce)': { transition: 'none', '& svg': { transition: 'none' } },
          // Joy's own outlined rules read these variables, so feeding them beats restating hover and press.
          // Joy paints aria-pressed="true" with the Active fill, so that one carries the resting glass.
          ...(enabled && {
            '--variant-outlinedBg': primaryGlassFill(),
            '--variant-outlinedHoverBg': primaryGlassFill(0.24),
            '--variant-outlinedActiveBg': primaryGlassFill(),
            '--variant-outlinedBorder': PRIMARY_GLASS_BORDER,
            '--variant-outlinedHoverBorder': PRIMARY_GLASS_BORDER,
            '--Icon-color': theme.vars.palette.text.primary,
            [theme.getColorSchemeSelector('dark')]: { '--Icon-color': theme.vars.palette.common.white },
          }),
        })}
      >
        {/* toolbarIconSx sets the icon's own colour, which would override the glass ink when on. */}
        <HistoryToggleOffOutlinedIcon sx={enabled ? undefined : toolbarIconSx()} />
      </IconButton>
    </Tooltip>
  );
};

export default TemporaryChatToggle;
