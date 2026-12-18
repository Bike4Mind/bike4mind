import { StatusBreakGlassQuarantine } from '@bike4mind/database';
import type { QuarantinedEntry } from './reconcile';

/**
 * Records a refused break-glass entry for admin review. Keyed on {entryHash, writtenSeq} with
 * $setOnInsert, so a re-run over the same file adds no row and never overwrites a resolution.
 */
export async function quarantineEntry({
  entryHash,
  writtenSeq,
  reason,
  entry,
  journalKey,
  actorId,
}: QuarantinedEntry): Promise<void> {
  await StatusBreakGlassQuarantine.updateOne(
    { entryHash, writtenSeq },
    {
      $setOnInsert: {
        entryHash,
        writtenSeq,
        reason,
        entry,
        ...(journalKey ? { journalKey } : {}),
        ...(actorId ? { actorId } : {}),
      },
    },
    { upsert: true, runValidators: true }
  );
}
