import {
  IDataLakeRepository,
  IUserDocument,
  OVERWATCH_SYSTEM_USER_EMAIL,
  PLATFORM_LAKES_SYSTEM_USER_EMAIL,
  PLATFORM_LAKES_SYSTEM_USER_ID,
} from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';

interface GetSystemUserAdapters {
  db: {
    users: {
      findByEmail: (email: string) => Promise<IUserDocument | null>;
      findOrCreateByEmail: (email: string, defaults: Partial<IUserDocument>) => Promise<IUserDocument>;
      findById: (id: string) => Promise<IUserDocument | null>;
    };
  };
}

// Module-level in-process cache: avoids DB round-trip on every ingest key mint
let cachedSystemUserId: string | null = null;

export const getOrCreateOverwatchSystemUser = async (adapters: GetSystemUserAdapters): Promise<IUserDocument> => {
  const { db } = adapters;

  // Self-heal: evict cache if findById returns null (user was deleted)
  if (cachedSystemUserId) {
    const cached = await db.users.findById(cachedSystemUserId);
    if (cached) return cached;
    cachedSystemUserId = null;
  }

  // Atomic upsert - safe under concurrent first-mint race (E11000 handled in adapter)
  const user = await db.users.findOrCreateByEmail(OVERWATCH_SYSTEM_USER_EMAIL, {
    name: 'Overwatch System',
    username: 'overwatch-system',
    isSystem: true,
    isAdmin: false,
    email: OVERWATCH_SYSTEM_USER_EMAIL,
  });

  cachedSystemUserId = user.id;
  return user;
};

/** Exported for test isolation - reset the in-process cache between tests */
export const _resetSystemUserCache = () => {
  cachedSystemUserId = null;
};

interface PlatformLakesSystemUserAdapters {
  db: {
    users: GetSystemUserAdapters['db']['users'];
    dataLakes: Pick<IDataLakeRepository, 'findOne'>;
  };
  logger?: Pick<Logger, 'error'>;
}

export class PlatformLakesPrincipalMissingError extends Error {
  constructor() {
    super('The platform lakes system user is missing while platform lakes exist');
    this.name = 'PlatformLakesPrincipalMissingError';
  }
}

/**
 * The principal every platform lake is owned by and every platform-lake spend is recorded under.
 * Created once, with a fixed id, on first use. Unlike the Overwatch user it is never re-minted: once
 * a platform lake exists, a missing principal throws and logs, because every owner grant and memory
 * row points at its id. Stored `isAdmin: false` so it never passes an admin bypass.
 */
export const getOrCreatePlatformLakesSystemUser = async (
  adapters: PlatformLakesSystemUserAdapters
): Promise<IUserDocument> => {
  const { db, logger } = adapters;
  const existing = await db.users.findById(PLATFORM_LAKES_SYSTEM_USER_ID);
  if (existing) return existing;

  if (await db.dataLakes.findOne({ ownerKind: 'platform' })) {
    logger?.error('Platform lakes system user is missing while platform lakes exist; refusing to re-create it');
    throw new PlatformLakesPrincipalMissingError();
  }

  const created = await db.users.findOrCreateByEmail(PLATFORM_LAKES_SYSTEM_USER_EMAIL, {
    _id: PLATFORM_LAKES_SYSTEM_USER_ID,
    name: 'Platform Lakes System',
    username: 'platform-lakes-system',
    isSystem: true,
    isAdmin: false,
    email: PLATFORM_LAKES_SYSTEM_USER_EMAIL,
  } as Partial<IUserDocument>);
  // The upsert matches on email: a pre-existing account under that address would come back with another id.
  if (String(created.id) !== PLATFORM_LAKES_SYSTEM_USER_ID) {
    logger?.error('The platform lakes system email is held by an account with a different id');
    throw new Error('The platform lakes system user did not resolve to its fixed id');
  }
  return created;
};
