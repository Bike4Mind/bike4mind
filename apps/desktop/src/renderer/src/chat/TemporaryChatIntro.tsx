import Box from '@mui/joy/Box';
import Typography from '@mui/joy/Typography';
import { keyframes } from '@mui/system';
import { EMPTY_STATE_ATTRIBUTE } from '../ambientGlow';
import { TemporaryChatIcon } from './icons';

const fade = keyframes({ from: { opacity: 0 }, to: { opacity: 1 } });

/** What a blank chat says once temporary chat is on, in place of the suggestion cards. */
export function TemporaryChatIntro() {
  return (
    <Box
      sx={{
        width: '100%',
        minWidth: 0,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        textAlign: 'center',
        animation: `${fade} 150ms ease-out both`,
        '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
      }}
      {...{ [EMPTY_STATE_ATTRIBUTE]: true }}
      data-testid="chat-temporary-intro"
    >
      <Box
        sx={{
          width: 48,
          height: 48,
          display: 'grid',
          placeItems: 'center',
          borderRadius: 'lg',
          bgcolor: 'primary.softBg',
          color: 'primary.softColor',
        }}
      >
        <TemporaryChatIcon size={24} />
      </Box>
      <Typography level="title-lg" component="h2" sx={{ mt: 1.5 }} data-testid="chat-temporary-intro-heading">
        Temporary chat
      </Typography>
      <Typography level="body-sm" textColor="text.tertiary" sx={{ mt: 0.5, maxWidth: 460 }}>
        Works like any other chat while it&apos;s open. It won&apos;t appear in your chat list or search, isn&apos;t
        saved to Bike4Mind web or to your history on this computer, and is deleted as soon as you leave it.
      </Typography>
    </Box>
  );
}
