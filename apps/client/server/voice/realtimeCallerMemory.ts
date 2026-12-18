import type { Belief } from '@bike4mind/memory';
import { recallMementosV2 } from '@bike4mind/server-utils/memory/recallMementosV2';
import { createUserMemoryStore } from '@bike4mind/server-utils/memory/userMemoryStore';

/** Facts handed to the agent when a call starts; every one rides in each turn of the call. */
export const TOP_FACTS = 40;
export const FACT_MAX_CHARS = 200;

const SALIENCE_RANK = { hot: 0, warm: 1, cold: 2 } as const;

const rankOf = (belief: Belief) => SALIENCE_RANK[belief.salience ?? 'warm'];

// A fact is spoken context, one line each: a line break inside one would read as a new entry.
function cleanFacts(facts: string[], limit: number): string[] {
  const seen = new Set<string>();
  for (const fact of facts) {
    const clean = fact.replace(/\s+/g, ' ').trim().slice(0, FACT_MAX_CHARS);
    if (clean) seen.add(clean);
    if (seen.size === limit) break;
  }
  return [...seen];
}

/**
 * What the caller has saved about themselves, for a realtime voice call: with a query, the facts
 * that match it by meaning; without one, the facts most worth knowing up front. `ledger` says
 * whether the newer memory is read along with the mementos.
 */
export async function callerMemoryFacts(
  userId: string,
  { query, ledger }: { query?: string; ledger: boolean }
): Promise<string[]> {
  if (query) {
    // `enabled` skips the opt-in lookup: the caller has already decided which memory is on.
    const recalled = (await recallMementosV2(userId, query, { enabled: true, ledger })) ?? [];
    return cleanFacts(
      recalled.map(({ fact }) => fact),
      recalled.length
    );
  }

  const profile = await createUserMemoryStore(userId, { ledger }).readProfile({ kind: 'user', id: userId });
  if (!profile) return [];
  const ranked = profile.beliefs
    .filter(belief => !belief.shredded)
    .sort((a, b) => rankOf(a) - rankOf(b) || Date.parse(b.lastAffirmedAt) - Date.parse(a.lastAffirmedAt));
  return cleanFacts(
    ranked.map(({ fact }) => fact),
    TOP_FACTS
  );
}
