import { createHash } from 'node:crypto';
import { lakeMemoryExtractionInput } from '@bike4mind/services/llm';
import type { EvidenceTier } from '@bike4mind/memory';

export function lakeMemoryScopeKey(lake: {
  id: string;
  createdByUserId: string;
  datalakeTag: string;
  fileTagPrefix?: string;
}): string {
  return createHash('sha256')
    .update(JSON.stringify([lake.id, lake.createdByUserId, lake.datalakeTag, lake.fileTagPrefix ?? null]))
    .digest('hex');
}

export function lakeMemoryFingerprint(input: {
  scopeKey: string;
  fabFileId: string;
  title: string;
  text: string;
  tier: EvidenceTier;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        scope: input.scopeKey,
        source: input.fabFileId,
        tier: input.tier,
        extraction: lakeMemoryExtractionInput(input.title, input.text),
      })
    )
    .digest('hex');
}
