import { dataLakeRepository, lakeMemorySourceCoverageRepository, memoryLedgerRepository } from '@bike4mind/database';
import { memoryPrincipalKeyRepository } from '@bike4mind/database/models/ai/MemoryPrincipalKeyModel';
import type { dataLakeService } from '@bike4mind/services';
import { createKeyProvider } from '../memory/factCipher';
import { listPrincipalLedger } from '../memory/ledgerMemoryStore';

/** The production wiring for `rehomeLakeMemoryToPrincipal` and `withLakeMemoryFence`. */
export function createRehomeLakeMemoryDeps(): dataLakeService.RehomeLakeMemoryDeps {
  const keys = createKeyProvider(memoryPrincipalKeyRepository);
  return {
    dataLakeRepository,
    ledger: memoryLedgerRepository,
    keys: memoryPrincipalKeyRepository,
    coverage: lakeMemorySourceCoverageRepository,
    verifyChain: async (principal, ownerUserId) => {
      try {
        await listPrincipalLedger({ ledger: memoryLedgerRepository, keys, principal, ownerUserId });
        return { ok: true };
      } catch {
        return { ok: false };
      }
    },
  };
}
