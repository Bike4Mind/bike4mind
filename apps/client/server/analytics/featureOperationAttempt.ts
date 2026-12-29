import type { Request } from 'express';
import { resolveClientSurface, type FeatureOperationFeature, type IUserDocument } from '@bike4mind/common';
import {
  recordFeatureOperationAttempt,
  settleFeatureOperationFromJobs,
  settleFeatureOperationFromQuest,
} from '@bike4mind/server-utils/analytics/featureOperations';
import { isInProcessDispatch } from '@bike4mind/server-utils/auth/dispatchMarker';

type AttemptUser = Pick<IUserDocument, 'id' | 'isSystem'> & { impersonatedBy?: string; oauthGrant?: unknown };

/**
 * Record an admitted attempt for the request's user, attributed to the client the request came from (the same
 * classifier as the per-user client stamp). An impersonated or system session is not the user's own use. A quest
 * or job that already settled before the attempt row existed is settled here, since its settle site found no row.
 */
export async function recordRequestFeatureAttempt(
  req: Pick<Request<unknown, unknown, unknown, unknown>, 'user' | 'headers' | 'logger' | 'apiKeyInfo'>,
  input:
    | { feature: FeatureOperationFeature; operationId: string; outcomeSource: 'quest' }
    | { feature: FeatureOperationFeature; operationId: string; outcomeSource: 'jobs'; jobIds: string[] }
): Promise<void> {
  const user = req.user as AttemptUser | undefined;
  if (!user || user.isSystem === true || user.impersonatedBy) return;
  const { surface } = resolveClientSurface(req.headers as Record<string, string | undefined>, {
    delegatedCredential: !!req.apiKeyInfo || !!user.oauthGrant,
  });
  const { feature, operationId, outcomeSource } = input;
  await recordFeatureOperationAttempt(
    {
      feature,
      operationId,
      outcomeSource,
      userId: user.id,
      client: surface,
      ...(isInProcessDispatch(req) && { countedByCaller: true }),
    },
    req.logger
  );
  if (input.outcomeSource === 'quest') await settleFeatureOperationFromQuest(operationId, req.logger);
  else await settleFeatureOperationFromJobs(input.jobIds, req.logger);
}
