import { FC } from 'react';
import { Avatar, Box, Typography, useTheme } from '@mui/joy';
import { keyframes } from '@mui/system';
import { useGetUser } from '@client/app/hooks/data/user';
import { collaboratorColor } from '@client/app/utils/collaboratorColor';

const pulse = keyframes({ '0%, 80%, 100%': { opacity: 0.3 }, '40%': { opacity: 1 } });

const initialsOf = (name: string) =>
  name
    .trim()
    .split(/[\s._@-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map(part => part[0])
    .join('')
    .toUpperCase();

/** Above the composer in a shared notebook while another person's turn is running: who is asking. */
const OthersTurnNotice: FC<{ userId: string }> = ({ userId }) => {
  const theme = useTheme();
  const { data: user } = useGetUser(userId);
  const color = collaboratorColor(userId, theme.palette.mode === 'dark' ? 'dark' : 'light');
  const name = user?.name || user?.username || 'Someone';

  return (
    <Box
      data-testid="others-turn-notice"
      data-author-id={userId}
      role="status"
      sx={{ display: 'flex', alignItems: 'center', gap: '8px', px: '4px', minHeight: 24 }}
    >
      <Avatar
        size="sm"
        src={user?.photoUrl ?? undefined}
        sx={{
          '--Avatar-size': '20px',
          fontSize: '8.5px',
          fontWeight: 600,
          backgroundColor: color,
          color: 'background.body',
        }}
      >
        {initialsOf(name)}
      </Avatar>
      <Typography level="body-sm">
        <Typography component="span" sx={{ fontWeight: 600, color: 'text.primary' }}>
          {name}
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
              backgroundColor: color,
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
