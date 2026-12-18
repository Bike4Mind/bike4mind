import { memoryLedgerRepository } from '@bike4mind/database/models/ai/MemoryLedgerEventModel';
import { memoryPrincipalKeyRepository } from '@bike4mind/database/models/ai/MemoryPrincipalKeyModel';
import { mementoRepository } from '@bike4mind/database/models/content/MementoModel';
import { mergeStores, type MemoryStore } from '@bike4mind/memory';
import { createKeyProvider } from './factCipher';
import { createLedgerMemoryStore } from './ledgerMemoryStore';
import { createUserMementoMemoryStore } from './userMementoMemoryStore';

/**
 * A user's whole memory: their ledger merged with their mementos, so one read covers both
 * generations with no backfill. Owner-scoped: it reads `userId`'s own memory and nothing else.
 */
export function createUserMemoryStore(userId: string): MemoryStore {
  return mergeStores([
    createLedgerMemoryStore({
      ledger: memoryLedgerRepository,
      keys: createKeyProvider(memoryPrincipalKeyRepository),
      ownerUserId: userId,
    }),
    createUserMementoMemoryStore({ mementos: mementoRepository, ownerUserId: userId }),
  ]);
}
