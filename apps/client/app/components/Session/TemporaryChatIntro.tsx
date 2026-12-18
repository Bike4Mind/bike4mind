import React from 'react';
import Box from '@mui/joy/Box';
import Typography from '@mui/joy/Typography';
import HistoryToggleOffOutlinedIcon from '@mui/icons-material/HistoryToggleOffOutlined';
import { PRIMARY_GLASS_BORDER, primaryGlassFill } from '@client/app/components/common/primaryGlass';

export const TEMPORARY_CHAT_INTRO_TEXT =
  "Works like any other chat while it's open. It won't appear in your notebook list or search, won't be used " +
  "for memory, and can't be shared, exported, published or added to a project. It's deleted as soon as you " +
  'close it.';

/**
 * What the new-chat splash shows in place of the logo and greeting while the Temporary chat button is on.
 * The icon tile takes the logo's size, so switching the choice on and off does not move the heading.
 */
const TemporaryChatIntro: React.FC<{ isMobile: boolean }> = ({ isMobile }) => (
  <Box
    data-testid="notebook-splash-temporary-intro"
    sx={{
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      gap: { xs: 1.5, sm: 2 },
      textAlign: 'center',
    }}
  >
    <Box
      aria-hidden
      sx={theme => ({
        width: isMobile ? '48px' : '64px',
        height: isMobile ? '48px' : '64px',
        flexShrink: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: isMobile ? '12px' : '16px',
        border: `1px solid ${PRIMARY_GLASS_BORDER}`,
        bgcolor: primaryGlassFill(),
        color: 'text.primary',
        [theme.getColorSchemeSelector('dark')]: { color: 'common.white' },
      })}
    >
      <HistoryToggleOffOutlinedIcon sx={{ fontSize: isMobile ? 26 : 34, color: 'inherit' }} />
    </Box>

    {/* 600px sets the description in three lines on desktop; 560px is the tightest fit, so this leaves slack. */}
    <Box sx={{ maxWidth: '600px' }}>
      <Typography level={isMobile ? 'h3' : 'h2'} sx={{ color: 'text.primary', fontWeight: 500 }}>
        Temporary chat
      </Typography>
      <Typography level="body-md" sx={{ mt: 1.5, color: 'text.secondary', textWrap: 'pretty' }}>
        {TEMPORARY_CHAT_INTRO_TEXT}
      </Typography>
    </Box>
  </Box>
);

export default TemporaryChatIntro;
