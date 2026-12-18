import { z } from 'zod';
import { wrappedBlobKeyId } from './wrappedKeyCipher';

// The vault document TokenVault writes (main/auth/tokenVault.ts); must stay in step with it.
const vaultTokensSchema = z.object({ tokens: z.record(z.string(), z.unknown()) });

/**
 * The distinct key ids that sealed blobs in the vault name, so a lost key reference can be
 * recovered from the blobs themselves. An absent or unparseable vault holds no recoverable blob;
 * a read that fails rejects, since what the vault holds is then unknown.
 */
export async function readSealedKeyIds(readVault: () => Promise<string | null>): Promise<string[]> {
  const raw = await readVault();
  if (raw === null) return [];
  let document: unknown;
  try {
    document = JSON.parse(raw);
  } catch {
    return [];
  }
  const parsed = vaultTokensSchema.safeParse(document);
  if (!parsed.success) return [];
  const keyIds = new Set<string>();
  for (const blob of Object.values(parsed.data.tokens)) {
    if (typeof blob !== 'string') continue;
    const keyId = wrappedBlobKeyId(Buffer.from(blob, 'base64'));
    if (keyId) keyIds.add(keyId);
  }
  return [...keyIds];
}
