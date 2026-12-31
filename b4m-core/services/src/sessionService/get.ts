import {
  ISessionRepository,
  IUserRepository,
  NotFoundError,
  attachSpaceReach,
  secureParameters,
  type SpaceReach,
} from '@bike4mind/common';
import { z } from 'zod';

const getSessionSchema = z.object({
  id: z.string(),
});

type GetSessionParameters = z.infer<typeof getSessionSchema>;

interface GetSessionAdapters {
  db: {
    sessions: ISessionRepository;
    users: IUserRepository;
  };
}

/** `spaceReach` lets Space shares count; the user is re-fetched here, so the caller passes it in. */
export const getSession = async (
  userId: string,
  parameters: GetSessionParameters,
  { db }: GetSessionAdapters,
  options?: { spaceReach?: SpaceReach }
) => {
  const { id } = secureParameters(parameters, getSessionSchema);

  const user = await db.users.findById(userId);
  if (!user) throw new NotFoundError('User not found');
  if (options?.spaceReach) attachSpaceReach(user, options.spaceReach);

  const session = await db.sessions.shareable.findAccessibleById(user, id);
  if (!session) throw new NotFoundError('Session not found');

  return session;
};
