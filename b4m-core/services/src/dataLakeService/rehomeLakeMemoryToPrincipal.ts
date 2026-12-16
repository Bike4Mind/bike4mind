import { PLATFORM_LAKES_SYSTEM_USER_ID, type IDataLakeDocument } from '@bike4mind/common';
import { withLakeMemoryFence, type LakeMemoryFenceDeps } from './lakeMemoryFence';

export type LakeChainVerdict = { ok: true } | { ok: false; brokenAt?: number };

export interface RehomeLakeMemoryDeps extends LakeMemoryFenceDeps {
  ledger: {
    head(principalKind: 'lake', principalId: string): Promise<{ seq: number } | null>;
    reassignPrincipalOwner(principalKind: 'lake', principalId: string, ownerUserId: string): Promise<number>;
    countOwnedBy(principalKind: 'lake', principalId: string, ownerUserId: string): Promise<number>;
  };
  keys: { reassignPrincipalOwner(principalKind: 'lake', principalId: string, ownerUserId: string): Promise<number> };
  coverage: { reassignOwner(datalakeTag: string, ownerUserId: string): Promise<number> };
  /** Decrypts and verifies the lake's whole chain under `ownerUserId`; supplied by the host. */
  verifyChain(principal: { kind: 'lake'; id: string }, ownerUserId: string): Promise<LakeChainVerdict>;
}

export interface RehomeLakeMemoryResult {
  eventsMoved: number;
  keysMoved: number;
  coverageMoved: number;
}

/**
 * Move a lake's memory rows (key, ledger events, source coverage) to the platform principal.
 *
 * Filtered by the lake principal, not by the old owner, so a straggler under any owner moves too,
 * and a re-run finds nothing to move. The chain hash and the cipher carry no owner, so nothing is
 * re-sealed. Afterwards the whole chain must verify and every event must carry the new owner: a
 * partial move would hide events from an owner-scoped read and verification fails on the gap.
 *
 * Takes the write fence itself unless the caller already holds it (`fenceHeld`), as the transfer
 * does across its own owner flip via `withLakeMemoryFence`.
 */
export async function rehomeLakeMemoryToPrincipal(
  lake: Pick<IDataLakeDocument, 'id' | 'datalakeTag'>,
  deps: RehomeLakeMemoryDeps,
  options: { fenceHeld?: boolean } = {}
): Promise<RehomeLakeMemoryResult> {
  const tag = lake.datalakeTag;
  if (!tag) throw new Error('Lake has no datalakeTag; it has no memory principal to move');
  const target = PLATFORM_LAKES_SYSTEM_USER_ID;

  const move = async (): Promise<RehomeLakeMemoryResult> => {
    const keysMoved = await deps.keys.reassignPrincipalOwner('lake', tag, target);
    const eventsMoved = await deps.ledger.reassignPrincipalOwner('lake', tag, target);
    const coverageMoved = await deps.coverage.reassignOwner(tag, target);

    const head = await deps.ledger.head('lake', tag);
    if (head) {
      const owned = await deps.ledger.countOwnedBy('lake', tag, target);
      if (owned !== head.seq + 1) {
        throw new Error(`Lake memory re-home incomplete: ${owned} of ${head.seq + 1} events moved`);
      }
      const verdict = await deps.verifyChain({ kind: 'lake', id: tag }, target);
      if (!verdict.ok) throw new Error(`Lake memory chain failed verification after re-home at ${verdict.brokenAt}`);
    }
    return { eventsMoved, keysMoved, coverageMoved };
  };

  return options.fenceHeld ? move() : withLakeMemoryFence(lake.id, move, deps);
}
