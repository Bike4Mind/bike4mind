import { isUnconfiguredSecret } from '@bike4mind/common';
import { cacheRepository } from '@bike4mind/database/models/infra/ops/CacheModel';
import { Config } from '@bike4mind/server-utils/utils/config';
import { createAtlasReader, type AtlasCache, type AtlasCredentials, type AtlasReader } from './atlasAdapter';

/** All three set and none a placeholder, or null: a partly configured account stays off. */
export function readAtlasCredentials(values: {
  clientId: string | undefined;
  clientSecret: string | undefined;
  projectId: string | undefined;
}): AtlasCredentials | null {
  const { clientId, clientSecret, projectId } = values;
  if (isUnconfiguredSecret(clientId) || isUnconfiguredSecret(clientSecret) || isUnconfiguredSecret(projectId)) {
    return null;
  }
  return { clientId: clientId!.trim(), clientSecret: clientSecret!.trim(), projectId: projectId!.trim() };
}

const mongoCache: AtlasCache = {
  async read(key) {
    return (await cacheRepository.findByKey(key))?.result ?? null;
  },
  async write(key, value, ttlMs) {
    await cacheRepository.createOrUpdate({ key, result: value, expiresAt: new Date(Date.now() + ttlMs) });
  },
  async claim(key, ttlMs) {
    return (await cacheRepository.claimDedup(key, { at: Date.now() }, ttlMs)).claimed;
  },
  async reserve(key, amount, limit, windowMs) {
    return (
      await cacheRepository.tryAddWithinLimitFixedWindow(key, amount, limit, windowMs, { outsideTransaction: true })
    ).success;
  },
};

let reader: AtlasReader | undefined;

/** Built on first use so the token stays cached per instance; self-host and unconfigured stages answer not_configured. */
export function defaultAtlasReader(): AtlasReader {
  reader ??= createAtlasReader({
    credentials: readAtlasCredentials({
      clientId: Config.STATUS_ATLAS_CLIENT_ID,
      clientSecret: Config.STATUS_ATLAS_CLIENT_SECRET,
      projectId: Config.STATUS_ATLAS_PROJECT_ID,
    }),
    stage: Config.STAGE,
    cache: mongoCache,
  });
  return reader;
}
