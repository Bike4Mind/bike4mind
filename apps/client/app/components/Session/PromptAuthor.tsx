import { FC, type ReactNode } from 'react';
import { Box, Typography, useTheme } from '@mui/joy';
import { useGetUser } from '@client/app/hooks/data/user';
import { collaboratorColor } from '@client/app/utils/collaboratorColor';

interface PromptAuthorProps {
  /** Who sent the message. */
  userId: string;
  children: ReactNode;
}

/**
 * Wraps a message someone else sent in a shared notebook: their name above it and a thin outline
 * on its bubble, both in that person's colour. The viewer's own messages are never wrapped.
 */
const PromptAuthor: FC<PromptAuthorProps> = ({ userId, children }) => {
  const theme = useTheme();
  const { data: user } = useGetUser(userId);
  const color = collaboratorColor(userId, theme.palette.mode === 'dark' ? 'dark' : 'light');
  const name = user?.name || user?.username;

  return (
    <Box
      data-testid="prompt-author"
      data-author-id={userId}
      sx={{
        display: 'flex',
        flexDirection: 'column',
        gap: '5px',
        // UserPrompt's bubble already has a hairline; it takes the person's colour.
        '& .prompt-content': { borderColor: color },
      }}
    >
      {name && (
        <Typography
          data-testid="prompt-author-name"
          level="body-xs"
          sx={{ alignSelf: 'flex-end', fontWeight: 600, color, lineHeight: '16px' }}
        >
          {name}
        </Typography>
      )}
      {children}
    </Box>
  );
};

export default PromptAuthor;
