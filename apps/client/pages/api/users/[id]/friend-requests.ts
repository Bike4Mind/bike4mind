import { compareMongoIds } from '@bike4mind/db-core';
import { friendshipRepository } from '@bike4mind/database/models/social/FriendshipModel';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { listPendingFriendRequests } from '@bike4mind/services/friendshipService/list';
import { baseApi } from '@server/middlewares/baseApi';

const handler = baseApi().get(async (req, res) => {
  const userId = req.user.id;

  const friends = await listPendingFriendRequests(
    { userId },
    {
      db: {
        friendship: friendshipRepository,
        users: userRepository,
      },
      compareId: (id1, id2) => compareMongoIds(id1 as string, id2 as string),
    }
  );
  return res.json(friends);
});

export default handler;
