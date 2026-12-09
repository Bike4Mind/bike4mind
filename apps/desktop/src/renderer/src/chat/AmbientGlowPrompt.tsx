import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import IconButton from '@mui/joy/IconButton';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import { useAmbientGlowPreference } from '../ambientGlow';
import { CloseIcon } from './icons';

/**
 * The one-time corner card that introduces the ambient glow. Every answer sets the same switch
 * as Settings > General > Ambient glow and retires the card for good; the X keeps the glow.
 */
export function AmbientGlowPrompt() {
  const promptSeen = useAmbientGlowPreference(state => state.promptSeen);
  const choose = useAmbientGlowPreference(state => state.choose);
  if (promptSeen) return null;

  return (
    <Box
      role="dialog"
      aria-labelledby="ambient-glow-prompt-title"
      data-testid="ambient-glow-prompt"
      sx={{
        position: 'absolute',
        right: 24,
        bottom: 110,
        zIndex: 20,
        width: 320,
        p: 2,
        pb: 1.75,
        borderRadius: 'lg',
        border: '1px solid',
        borderColor: 'divider',
        bgcolor: 'background.popup',
        boxShadow: 'lg',
      }}
    >
      <IconButton
        size="sm"
        variant="plain"
        color="neutral"
        aria-label="Dismiss and keep the glow"
        data-testid="ambient-glow-prompt-dismiss"
        onClick={() => choose(true, 'prompt_dismissed')}
        sx={{ position: 'absolute', top: 6, right: 6 }}
      >
        <CloseIcon />
      </IconButton>
      <Typography id="ambient-glow-prompt-title" level="title-sm" sx={{ mb: 0.75, pr: 3 }}>
        New: ambient glow
      </Typography>
      <Typography level="body-sm" sx={{ mb: 1.5 }}>
        A soft glow now sits behind your chats. Keep it, or switch back to a plain background?
      </Typography>
      <Stack direction="row" spacing={1}>
        <Button size="sm" data-testid="ambient-glow-prompt-keep" onClick={() => choose(true, 'prompt')}>
          Keep the glow
        </Button>
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          data-testid="ambient-glow-prompt-turn-off"
          onClick={() => choose(false, 'prompt')}
        >
          Turn it off
        </Button>
      </Stack>
      <Typography level="body-xs" sx={{ mt: 1.25 }}>
        You can change this anytime in Settings &gt; General.
      </Typography>
    </Box>
  );
}
