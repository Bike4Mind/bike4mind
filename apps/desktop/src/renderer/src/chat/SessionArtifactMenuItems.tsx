import Box from '@mui/joy/Box';
import MenuItem from '@mui/joy/MenuItem';
import Typography from '@mui/joy/Typography';
import { useTheme } from '@mui/joy/styles';
import { avatarColors, initialOf, typeLabel } from './artifactLibrary';
import { ArtifactIcon } from './icons';
import { updatedLabel, type SessionArtifact } from './sessionArtifacts';

export function SessionArtifactMenuItems({
  artifacts,
  onOpen,
}: {
  artifacts: readonly SessionArtifact[];
  onOpen: (entry: SessionArtifact) => void;
}) {
  const mode = useTheme().palette.mode;

  return (
    <>
      <Typography
        component="li"
        role="presentation"
        level="body-xs"
        textColor="text.tertiary"
        startDecorator={<ArtifactIcon />}
        sx={{ px: 1.5, py: 0.5 }}
      >
        {artifacts.length ? 'Artifacts in this session' : 'No artifacts in this session'}
      </Typography>
      {artifacts.map(entry => {
        const avatar = avatarColors(entry.key, mode);
        const updated = updatedLabel(entry.updatedAt);
        return (
          <MenuItem
            key={entry.key}
            onClick={() => onOpen(entry)}
            sx={{ gap: 1.25 }}
            data-testid="chat-session-artifacts-item"
            data-artifact-key={entry.key}
          >
            <Box
              aria-hidden="true"
              sx={{
                flexShrink: 0,
                width: 26,
                height: 26,
                borderRadius: 'sm',
                display: 'grid',
                placeItems: 'center',
                bgcolor: avatar.background,
                color: avatar.color,
                fontSize: 12,
                fontWeight: 600,
                userSelect: 'none',
              }}
            >
              {initialOf(entry.artifact.title)}
            </Box>
            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Typography level="body-sm" textColor="inherit" noWrap title={entry.artifact.title}>
                {entry.artifact.title}
              </Typography>
              <Typography level="body-xs" textColor="text.tertiary" noWrap>
                {typeLabel(entry.artifact.type)}
                {updated && (
                  <>
                    {' \u00b7 '}
                    <span data-testid="chat-session-artifacts-updated">{updated}</span>
                  </>
                )}
              </Typography>
            </Box>
          </MenuItem>
        );
      })}
    </>
  );
}
