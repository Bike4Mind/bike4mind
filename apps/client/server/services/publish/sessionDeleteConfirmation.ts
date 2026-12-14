import { mcpConfirmationRepository } from '@bike4mind/database/models/content/McpConfirmationModel';
import { sessionRepository } from '@bike4mind/database/models/auth/SessionModel';
import { NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { ConfirmationRequiredError } from './exposureCeiling';

/**
 * Freezes a key's notebook delete for its owner to approve and throws the 202 needs_confirmation, as every
 * unpublish does (exposureCeiling.ts). A notebook the user does not own is the same 404 the delete would give,
 * so a key cannot park a confirmation on someone else's id. executeMcpConfirmation.ts replays an approved one.
 */
export async function requestSessionDeleteConfirmation(input: {
  userId: string;
  sessionId: string;
  credentialKeyId: string;
}): Promise<never> {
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
