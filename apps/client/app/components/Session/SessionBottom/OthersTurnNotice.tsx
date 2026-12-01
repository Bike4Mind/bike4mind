import { FC } from 'react';
import { Box, Typography } from '@mui/joy';
import { keyframes } from '@mui/system';
import CollaboratorAvatar from '@client/app/components/Session/CollaboratorAvatar';
import { useCollaborator } from '@client/app/hooks/useCollaborator';

const pulse = keyframes({ '0%, 80%, 100%': { opacity: 0.3 }, '40%': { opacity: 1 } });

/** Above the composer in a shared notebook while another person's turn is running: who is asking. */
const OthersTurnNotice: FC<{ userId: string }> = ({ userId }) => {
  const person = useCollaborator(userId);

  return (
    <Box
      data-testid="others-turn-notice"
      data-author-id={userId}
      role="status"
      sx={{ display: 'flex', alignItems: 'center', gap: '8px', px: '4px', minHeight: 24 }}
    >
      <CollaboratorAvatar person={person} size={20} />
      <Typography level="body-sm">
        <Typography component="span" sx={{ fontWeight: 600, color: 'text.primary' }}>
          {person.name ?? 'Someone'}
        </Typography>{' '}
        is asking
      </Typography>
      <Box aria-hidden sx={{ display: 'inline-flex', gap: '3px' }}>
        {[0, 1, 2].map(dot => (
          <Box
            key={dot}
            sx={{
              width: 4,
              height: 4,
              borderRadius: '50%',
              backgroundColor: person.color,
              '@media (prefers-reduced-motion: no-preference)': {
                animation: `${pulse} 1.2s ${dot * 0.2}s infinite ease-in-out`,
              },
            }}
          />
        ))}
      </Box>
    </Box>
  );
};

export default OthersTurnNotice;
