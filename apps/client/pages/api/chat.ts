import { chatContract } from '@bike4mind/common';
import { createChatTurnRoute } from '@server/chatCompletion/turns/chatTurnRoute';

export const config = {
  api: {
    externalResolver: true,
  },
};

export default createChatTurnRoute(chatContract);
