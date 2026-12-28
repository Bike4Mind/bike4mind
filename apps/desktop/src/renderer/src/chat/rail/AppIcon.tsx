import Box from '@mui/joy/Box';
import { initialOf } from '../artifactLibrary';

/** The default icon: an app's initial. Installed apps carry no icon of their own yet. */
export function AppIcon({ name }: { name: string }) {
  return (
    <Box
      aria-hidden="true"
      sx={{
        width: 40,
        height: 40,
        flexShrink: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 'md',
        bgcolor: 'primary.softBg',
        color: 'primary.softColor',
        fontSize: 'lg',
        fontWeight: 'lg',
      }}
    >
      {initialOf(name)}
    </Box>
  );
}
