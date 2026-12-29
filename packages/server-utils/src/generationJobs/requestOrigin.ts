import { resolveClientSurface, type ClientSurface, type IGenerationJobRepository } from '@bike4mind/common';
import type { FeatureUsedRequest } from '../analytics/featureUsed';

/** Where a request came from, kept with work that finishes after the request has ended. */
export interface RequestOrigin {
  client?: ClientSurface;
  impersonated?: boolean;
  /** Work left out of feature usage for another reason, e.g. a scheduled run. */
  notCounted?: boolean;
}

/** Classifies the client as recordRequestFeatureUsed does, so both count under the same one. */
export const requestOrigin = (req: Pick<FeatureUsedRequest, 'user' | 'headers' | 'apiKeyInfo'>): RequestOrigin => ({
  client: resolveClientSurface(req.headers as Record<string, string | undefined>, {
    delegatedCredential: !!req.apiKeyInfo || !!req.user?.oauthGrant,
  }).surface,
  ...(req.user?.impersonatedBy && { impersonated: true }),
});

/** The repository with `origin` stored on every job it creates. */
export const withJobOrigin = (
  repository: IGenerationJobRepository,
  { client, impersonated, notCounted }: RequestOrigin
): IGenerationJobRepository =>
  Object.assign(Object.create(repository) as IGenerationJobRepository, {
    createJob: (input: Parameters<IGenerationJobRepository['createJob']>[0]) =>
      repository.createJob({
        ...input,
        ...(client && { client }),
        ...(impersonated && { impersonated }),
        ...(notCounted && { notCounted }),
      }),
  });
