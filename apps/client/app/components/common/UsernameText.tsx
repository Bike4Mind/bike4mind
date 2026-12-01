import { useGetUser } from '@client/app/hooks/data/user';
import { CircularProgress } from '@mui/joy';
import React, { FC, useEffect, useState } from 'react';

export type UserIdentityFields = {
  email?: string | null;
  username?: string | null;
  name?: string | null;
};

/**
 * Picks the most identifying label a user record carries. `GET /api/users/:id` returns `email`
 * only to the user themself or an admin; everyone else gets the public profile (username, name),
 * so a caller that prefers email must still fall back to those.
 */
export const getUserDisplayLabel = (
  user: UserIdentityFields | null | undefined,
  preferEmail = false
): string | undefined => {
  if (!user) return undefined;
  const candidates = preferEmail ? [user.email, user.username, user.name] : [user.username, user.name, user.email];
  return candidates.find((candidate): candidate is string => !!candidate?.trim());
};

interface IProps {
  id: string;
  setUserName?: React.Dispatch<React.SetStateAction<string | null>>;
  postfix?: string;
  onSet?: (name: string) => void;
  parent?: React.ElementType;
  useEmail?: boolean;
  /** Shown when the user cannot be loaded or has no identifying field. Omitted: renders nothing. */
  fallbackLabel?: string;
}

const UsernameText: FC<IProps> = ({
  id,
  setUserName,
  onSet,
  postfix,
  parent: Parent,
  useEmail = false,
  fallbackLabel,
}) => {
  const [name, setName] = useState<string | null>(null);
  const query = useGetUser(id);

  useEffect(() => {
    const userIdentifier = getUserDisplayLabel(query.data, useEmail);
    if (!userIdentifier) return;

    if (setUserName) setUserName(userIdentifier);
    const fullName = userIdentifier + (postfix ?? '');
    if (onSet) onSet(fullName);
    setName(fullName);
  }, [query.data, setUserName, onSet, postfix, useEmail]);

  const innerComponent = (
    <>
      {query.isFetching && !name ? (
        <CircularProgress
          className="username-loading-indicator"
          sx={{
            ml: '5px',
            '--CircularProgress-size': '14px',
            '--CircularProgress-trackThickness': '2px',
            '--CircularProgress-progressThickness': '2px',
          }}
        />
      ) : (
        (name ?? fallbackLabel)
      )}
    </>
  );

  return Parent ? <Parent>{innerComponent}</Parent> : innerComponent;
};

export default UsernameText;
