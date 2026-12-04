import { FC } from 'react';
import { Avatar } from '@mui/joy';
import type { SxProps } from '@mui/joy/styles/types';
import type { Collaborator } from '@client/app/hooks/useCollaborator';

const FONT_PX = { 20: 8.5, 26: 10, 28: 10.5, 34: 12 } as const;

/**
 * A person's face in their own colour, the same wherever a shared notebook shows them. Its callers
 * live in premium overlays, so nothing in this repo imports it.
 */
const CollaboratorAvatar: FC<{
  person: Pick<Collaborator, 'initials' | 'photoUrl' | 'color'>;
  size: keyof typeof FONT_PX;
  /** On top of the face's own look: a ring, a border against what it sits on. */
  sx?: SxProps;
}> = ({ person, size, sx }) => (
  <Avatar
    src={person.photoUrl}
    sx={[
      {
        '--Avatar-size': `${size}px`,
        fontSize: `${FONT_PX[size]}px`,
        fontWeight: 600,
        backgroundColor: person.color,
        color: 'background.body',
        flex: 'none',
      },
      ...(Array.isArray(sx) ? sx : sx ? [sx] : []),
    ]}
  >
    {person.initials}
  </Avatar>
);

export default CollaboratorAvatar;
