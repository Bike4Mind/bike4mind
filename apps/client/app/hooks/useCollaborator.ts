import { useTheme } from '@mui/joy';
import { useGetUser } from '@client/app/hooks/data/user';
import { collaboratorColor } from '@client/app/utils/collaboratorColor';

/** Up to two initials from a name, username or address; '?' when there is nothing to take them from. */
export function initialsOf(name: string | undefined | null): string {
  const parts = (name ?? '')
    .trim()
    .split(/[\s._@-]+/)
    .filter(Boolean);
  if (parts.length === 0) return '?';
  return (parts[0][0] + (parts[1]?.[0] ?? '')).toUpperCase();
}

export interface Collaborator {
  /** Undefined until the person is known; callers choose their own stand-in. */
  name: string | undefined;
  /** First word of the name, for tight spots such as a pointer label. */
  shortName: string;
  initials: string;
  photoUrl: string | undefined;
  color: string;
}

/** How one person is shown wherever a shared notebook shows several: one name and one colour everywhere. */
export function useCollaborator(userId: string): Collaborator {
  const theme = useTheme();
  const { data: user } = useGetUser(userId);
  const name = user?.name || user?.username || undefined;
  return {
    name,
    shortName: (name ?? 'Someone').split(/\s+/)[0],
    initials: initialsOf(name),
    photoUrl: user?.photoUrl ?? undefined,
    color: collaboratorColor(userId, theme.palette.mode === 'dark' ? 'dark' : 'light'),
  };
}
