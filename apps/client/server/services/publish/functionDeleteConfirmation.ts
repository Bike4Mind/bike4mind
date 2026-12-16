import { callableFunctionRepository } from '@bike4mind/database/models/ai/CallableFunctionModel';
import { mcpConfirmationRepository } from '@bike4mind/database/models/content/McpConfirmationModel';
import { ForbiddenError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { ConfirmationRequiredError } from './exposureCeiling';
import { isReplayableKey } from './sessionDeleteConfirmation';

export const CONNECTOR_FUNCTION_DELETE_REFUSED =
  'A connector cannot delete functions. Delete it in the app, or with an MCP API key, whose delete the owner approves.';

/**
 * Freezes a key's function delete for its owner to approve and throws the 202 needs_confirmation, as
 * sessionDeleteConfirmation.ts does for a notebook. A function the user does not own is the route's own 404.
 * executeMcpConfirmation.ts replays an approved one through deleteCallableFunction.
 */
export async function requestFunctionDeleteConfirmation(input: {
  userId: string;
  functionId: string;
  credentialKeyId: string;
}): Promise<never> {
  if (!(await isReplayableKey(input.credentialKeyId))) throw new ForbiddenError(CONNECTOR_FUNCTION_DELETE_REFUSED);
  const fn = await callableFunctionRepository.findByIdForOwner(input.functionId, {
    ownerType: 'user',
    ownerKey: input.userId,
  });
  if (!fn) throw new NotFoundError('Tool not found');
  const pending = await mcpConfirmationRepository.create({
    userId: input.userId,
    credentialKeyId: input.credentialKeyId,
    operation: 'deleteFunction',
    publicId: null,
    frozen: { params: { functionId: input.functionId } },
    summary: { title: fn.slug || undefined, to: 'private' },
  });
  throw new ConfirmationRequiredError(pending);
}
