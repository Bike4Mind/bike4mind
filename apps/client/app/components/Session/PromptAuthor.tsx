import { FC, type ReactNode } from 'react';
import { Box, Typography } from '@mui/joy';
import { useUser } from '@client/app/contexts/UserContext';
import { useCollaborator } from '@client/app/hooks/useCollaborator';

interface PromptAuthorProps {
  /** Who sent the message, where the turn recorded it. */
  senderId: string | undefined;
  children: ReactNode;
}

/**
 * Signs a message someone else sent in a shared notebook: their name above it and a thin outline on
 * its bubble, both in that person's colour. The viewer's own messages pass through untouched.
 */
const PromptAuthor: FC<PromptAuthorProps> = ({ senderId, children }) => {
  const viewerId = useUser(s => s.currentUser)?.id;
  if (!senderId || !viewerId || senderId === viewerId) return <>{children}</>;
  return <Signed userId={senderId}>{children}</Signed>;
};

const Signed: FC<{ userId: string; children: ReactNode }> = ({ userId, children }) => {
  const { name, color } = useCollaborator(userId);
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
