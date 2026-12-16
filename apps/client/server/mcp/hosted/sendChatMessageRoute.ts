import { chatContract } from '@bike4mind/common';
import { createChatTurnRoute } from '@server/chatCompletion/turns/chatTurnRoute';

// Hosted MCP runs the chat turn handler in process, off the deprecated route; keep it in step with pages/api/chat.ts.
const { deprecated: _deprecated, ...hostedChatContract } = chatContract;

export const config = {
  api: {
    externalResolver: true,
  },
};

export default createChatTurnRoute(hostedChatContract);
