import Box from '@mui/joy/Box';
import { initialOf } from '../artifactLibrary';

/** The chosen emoji, or the app's initial. */
export function AppIcon({ name, icon }: { name: string; icon?: string | null }) {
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
      {icon ?? initialOf(name)}
    </Box>
  );
}
