import { FC } from 'react';
import { Avatar } from '@mui/joy';
import type { Collaborator } from '@client/app/hooks/useCollaborator';

const FONT_PX = { 20: 8.5, 26: 10, 34: 12 } as const;

/** A person's face in their own colour, the same wherever a shared notebook shows them. */
const CollaboratorAvatar: FC<{
  person: Pick<Collaborator, 'initials' | 'photoUrl' | 'color'>;
  size: keyof typeof FONT_PX;
}> = ({ person, size }) => (
  <Avatar
    src={person.photoUrl}
    sx={{
      '--Avatar-size': `${size}px`,
      fontSize: `${FONT_PX[size]}px`,
      fontWeight: 600,
      backgroundColor: person.color,
      color: 'background.body',
      flex: 'none',
    }}
  >
    {person.initials}
  </Avatar>
);

export default CollaboratorAvatar;
