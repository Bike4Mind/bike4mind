import { isDocumentSource } from '@bike4mind/common';
import { memoryLedgerRepository } from '@bike4mind/database/models/ai/MemoryLedgerEventModel';
import { memoryPrincipalKeyRepository } from '@bike4mind/database/models/ai/MemoryPrincipalKeyModel';
import { createKeyProvider } from './factCipher';
import { appendMemoryEvent, createLedgerMemoryStore } from './ledgerMemoryStore';

export function createLakeMemoryRefresher(params: {
  datalakeTag: string;
  ownerUserId: string;
  passStartedAt: Date;
  claimedAt: Date;
  remainingMs: () => number;
  ownsLease: () => Promise<boolean>;
}) {
  const principal = { kind: 'lake' as const, id: params.datalakeTag };
  const keys = createKeyProvider(memoryPrincipalKeyRepository);
  const store = createLedgerMemoryStore({ ledger: memoryLedgerRepository, keys, ownerUserId: params.ownerUserId });
  let profile: ReturnType<typeof store.readProfile> | undefined;
  let budget = 100;
  return async (
    source: string,
    checks: {
      matchesInput: () => Promise<boolean>;
      isLive: () => Promise<boolean>;
    }
  ): Promise<{ complete: boolean; refreshed: number }> => {
    profile ??= store.readProfile(principal);
    const beliefs = (await profile)?.beliefs ?? [];
    let refreshed = 0;
    for (const belief of beliefs) {
      if (
        belief.shredded ||
        !belief.sources?.includes(source) ||
        !belief.sources.every(isDocumentSource) ||
        Date.parse(belief.lastAffirmedAt) >= params.passStartedAt.getTime()
      )
        continue;
      if (budget === 0 || params.remainingMs() < 30_000) return { complete: false, refreshed };
      if (!(await params.ownsLease()) || !(await checks.matchesInput())) return { complete: false, refreshed };
      const event = await appendMemoryEvent(
        memoryLedgerRepository,
        keys,
        params.ownerUserId,
        {
          principal,
          kind: 'affirm',
          subject: belief.id,
          at: params.passStartedAt.toISOString(),
        },
        { subjectIsHashed: true, startedAt: params.claimedAt }
      );
      if (!event) return { complete: false, refreshed };
      if (!(await checks.isLive())) {
        await memoryLedgerRepository.markSourceShredded('lake', params.datalakeTag, params.ownerUserId, source);
        return { complete: false, refreshed };
      }
      belief.lastAffirmedAt = params.passStartedAt.toISOString();
      refreshed++;
      budget--;
    }
    return { complete: true, refreshed };
  };
}
