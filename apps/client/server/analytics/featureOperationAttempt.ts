import type { Request } from 'express';
import {
  resolveClientSurface,
  type FeatureOperationFeature,
  type FeatureOutcomeSource,
  type IUserDocument,
} from '@bike4mind/common';
import {
  recordFeatureOperationAttempt,
  settleFeatureOperationFromQuest,
} from '@bike4mind/server-utils/analytics/featureOperations';

type AttemptUser = Pick<IUserDocument, 'id' | 'isSystem'> & { impersonatedBy?: string; oauthGrant?: unknown };

/**
 * Record an admitted attempt for the request's user, attributed to the client the request came from (the same
 * classifier as the per-user client stamp). An impersonated or system session is not the user's own use. A quest
 * the processor already settled before the attempt row existed is settled here, since its settle site found no row.
 */
export async function recordRequestFeatureAttempt(
  req: Pick<Request<unknown, unknown, unknown, unknown>, 'user' | 'headers' | 'logger' | 'apiKeyInfo'>,
  input: { feature: FeatureOperationFeature; operationId: string; outcomeSource: FeatureOutcomeSource }
): Promise<void> {
  const user = req.user as AttemptUser | undefined;
  if (!user || user.isSystem === true || user.impersonatedBy) return;
  const { surface } = resolveClientSurface(req.headers as Record<string, string | undefined>, {
    delegatedCredential: !!req.apiKeyInfo || !!user.oauthGrant,
  });
  await recordFeatureOperationAttempt({ ...input, userId: user.id, client: surface }, req.logger);
  if (input.outcomeSource === 'quest') await settleFeatureOperationFromQuest(input.operationId, req.logger);
}
