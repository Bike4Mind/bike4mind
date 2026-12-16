import { mcpConfirmationRepository } from '@bike4mind/database/models/content/McpConfirmationModel';
import { sessionRepository } from '@bike4mind/database/models/auth/SessionModel';
import { UserApiKey } from '@bike4mind/database/models/auth/UserApiKeyModel';
import { ForbiddenError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';
import { ConfirmationRequiredError } from './exposureCeiling';

export const CONNECTOR_DELETE_REFUSED =
  'A connector cannot delete notebooks. Delete it in the app, or with an MCP API key, whose delete the owner approves.';

/**
 * True when `credentialKeyId` names a UserApiKey, the only credential loadKeyActor can replay. A connector's keyId is
 * a grant id, so every MCP confirmation request refuses it up front.
 */
export async function isReplayableKey(credentialKeyId: string): Promise<boolean> {
  return isValidObjectId(credentialKeyId) && !!(await UserApiKey.exists({ _id: credentialKeyId }));
}

/**
 * Freezes a key's notebook delete for its owner to approve and throws the 202 needs_confirmation, as every
 * unpublish does (exposureCeiling.ts). A notebook the user does not own is the same 404 the delete would give,
 * so a key cannot park a confirmation on someone else's id. executeMcpConfirmation.ts replays an approved one.
 * Only a UserApiKey can be replayed (loadKeyActor), so a connector, whose keyId is a grant id, is refused here
 * rather than left with a confirmation its owner could never approve.
 */
export async function requestSessionDeleteConfirmation(input: {
  userId: string;
  sessionId: string;
  credentialKeyId: string;
}): Promise<never> {
  if (!(await isReplayableKey(input.credentialKeyId))) throw new ForbiddenError(CONNECTOR_DELETE_REFUSED);
  const session = await sessionRepository.findByIdAndUserId(input.sessionId, input.userId);
  if (!session) throw new NotFoundError('Session not found');
  const pending = await mcpConfirmationRepository.create({
    userId: input.userId,
    credentialKeyId: input.credentialKeyId,
    operation: 'deleteSession',
    publicId: null,
    frozen: { params: { sessionId: input.sessionId } },
    summary: { title: session.name || undefined, to: 'private' },
  });
  throw new ConfirmationRequiredError(pending);
}
