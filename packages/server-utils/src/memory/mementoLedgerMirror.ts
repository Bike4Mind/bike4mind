import { memoryLedgerRepository } from '@bike4mind/database/models/ai/MemoryLedgerEventModel';
import { memoryPrincipalKeyRepository } from '@bike4mind/database/models/ai/MemoryPrincipalKeyModel';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import {
  isDocumentSource,
  isExperimentalFeatureEnabled,
  MEMENTO_DEDUP_SIMILARITY,
  type HasExperimentalFeatures,
} from '@bike4mind/common';
import {
  cosineSimilarity,
  figureScopedSubject,
  fromDisjointSources,
  resolveSubject,
  statesDifferentFigures,
  type EvidenceTier,
  type Principal,
} from '@bike4mind/memory';
import { appendMemoryEvent, createLedgerMemoryStore } from './ledgerMemoryStore';
import { createKeyProvider } from './factCipher';
import { Logger } from '@bike4mind/observability';

/**
 * The Mementos V2 WRITE seam.
 *
 * This began as a mirror - V1 persisted a memento and we copied it into the ledger - but V2 now writes
 * on its own. A V2 user's fact goes straight into their principal-scoped ledger with its own subject
 * resolution, its own semantic de-dup and its own vector, and no V1 memento is involved at all. That
 * independence is the point: it is what lets `enableMementos` be turned off today and the whole V1
 * memento pipeline be DELETED later without memory going deaf.
 *
 * While both flags are on the two still run side by side (a V2 user keeps getting V1 mementos too), so
 * a user can be flipped back with no data loss.
 */

/**
 * Per-user V2 opt-in, read from the user's experimental-features preferences. Shares one Map-aware
 * reader with the chat-completion gate (`isExperimentalFeatureEnabled`) so the read side and the
 * write side cannot drift - they disagreed once, and V2 silently captured facts it would never
 * inject.
 */
export async function isMementosV2Enabled(userId: string): Promise<boolean> {
  const user = (await userRepository.findById(userId)) as HasExperimentalFeatures | null;
  return isExperimentalFeatureEnabled(user, 'enableMementosV2');
}

/** One in-memory de-dup candidate for a write session, matched by embedding cosine. */
type DedupEntry = {
  /** The value to pass as the assert's subject to coalesce with this belief. */
  subject: string;
  /** Whether `subject` is ALREADY the stored HMAC (an existing belief) or plaintext (a fresh subject). */
  subjectIsHashed: boolean;
  embedding: number[];
  /** Carried so a coalesce can be checked for DISAGREEMENT before it replaces this belief. */
  fact: string;
  /** Carried for the same check: a differing figure from the SAME document is an update, not a conflict. */
  sources: string[];
};

/** The best (highest-cosine) entry at or above the de-dup threshold, or null. Pure. */
function bestDedupMatch(entries: DedupEntry[], embedding: number[]): DedupEntry | null {
  let best: DedupEntry | null = null;
  let bestSimilarity = -Infinity;
  for (const entry of entries) {
    const similarity = cosineSimilarity(embedding, entry.embedding);
    if (similarity >= MEMENTO_DEDUP_SIMILARITY && similarity > bestSimilarity) {
      best = entry;
      bestSimilarity = similarity;
    }
  }
  return best;
}

/** A batched append session for one principal's ledger. See `createLedgerAppendSession`. */
export interface LedgerAppendSession {
  /**
   * Returns false when the write was REFUSED because this principal's memory was erased after the
   * session opened (see appendMemoryEvent). A refusal is the correct outcome, not an error - callers
   * should stop appending rather than retry.
   */
  append(fact: {
    summary: string;
    evidenceTier: EvidenceTier;
    sources?: string[];
    embedding?: number[];
    /**
     * The belief's identity, stated outright instead of derived from `summary`. Plaintext - it is
     * hashed on the way to rest like any other subject.
     *
     * For a writer whose facts have a NATURAL key, which content-derived subjects cannot express:
     * `resolveSubject` is a token bag, so two facts worded identically are one belief no matter what
     * they are about, and an `assert` REPLACES, so the second silently takes the first's fact and
     * provenance. A curator's resolution belief is keyed on its finding for exactly that reason
     * (#3049) - re-ruling one finding coalesces, and two findings ruled with the same note do not.
     *
     * Bypasses the semantic de-dup entirely: the caller has already answered the question the
     * embedding search exists to answer.
     */
    subject?: string;
  }): Promise<boolean>;
}

/**
 * Open a batched write session for ONE principal's ledger. This is the principal-generic core of the V2
 * write path: `appendFactToLedger` is the single-fact convenience wrapper, `writeFactToLedger` is the
 * user specialization, and the lake-memory producer (#1440) is the batch caller, writing under
 * `{ kind: 'lake', id: datalakeTag }` owned by the lake's creator. `ownerUserId` is the DEK owner (whose
 * key seals the fact + vector at rest), which is a user even when the principal is not.
 *
 * SUBJECT SELECTION is the whole game, because the subject is the belief's identity: the fold keys
 * beliefs by it, so an assert on an EXISTING subject updates that belief in place and counts as another
 * presentation of it (raising its ACT-R activation), while an assert on a NEW subject creates a second
 * belief. The default subject is derived from the fact's words (`resolveSubject`), a sorted token bag
 * that coalesces only on near-identical wording ("favorite color is green" vs "favourite colour is
 * green" would fork into two). So when an embedding is supplied we first look for a semantic
 * near-duplicate and, if one exists, assert under ITS subject.
 *
 * WHY A SESSION rather than a per-fact function: finding that near-duplicate means reading the
 * principal's profile, which decrypts the whole append-only chain. A producer folding a data lake
 * appends hundreds of facts in a loop, so re-reading per fact is O(facts x chain) - quadratic in the
 * run, and worsening as the run's OWN writes lengthen the chain. The session reads the profile ONCE
 * (lazily, on the first fact that actually carries an embedding) and de-dups every fact against an
 * in-memory set it keeps current as it writes - so a later fact still coalesces with an earlier one from
 * the same run, exactly as the per-fact re-read used to, without re-decrypting the chain.
 *
 * Best-effort: a profile read that fails leaves the set empty and is logged, so facts still get written
 * (possibly as duplicate beliefs - a cosmetic loss, never a lost fact), mirroring the old per-fact path.
 */
export async function createLedgerAppendSession(params: {
  principal: Principal;
  /** DEK owner - the user whose key seals this principal's facts at rest. */
  ownerUserId: string;
  /**
   * When the caller's work began, for the crypto-shred fence (see appendMemoryEvent).
   *
   * Required, with NO default, for the same reason `appendMemoryEvent` refuses one: defaulting it to
   * the moment the session opens silently disables the fence for every caller whose work began
   * earlier, which is most of them. A lake extraction claims its lease and then awaits the key table,
   * a cursor re-read and a member page; a memento job runs an LLM extraction and an embedding call.
   * A shred landing in either window is stamped BEFORE a session-open default and would lift its own
   * tombstone, so the erased fact lands anyway. Pass the instant the UNIT OF WORK started - a run's
   * lease claim, a job's arrival, a request's arrival - not the instant you happen to write.
   */
  startedAt: Date;
}): Promise<LedgerAppendSession> {
  const keys = createKeyProvider(memoryPrincipalKeyRepository);
  const startedAt = params.startedAt;
  const entries: DedupEntry[] = [];
  let profileLoaded = false;

  // Lazy: a run with no embeddings (no API key) never needs the profile, so it never pays the decrypt -
  // the same "no embedding -> no read" shortcut the single-fact path had.
  const ensureProfileLoaded = async (): Promise<void> => {
    if (profileLoaded) return;
    profileLoaded = true;
    try {
      const store = createLedgerMemoryStore({
        ledger: memoryLedgerRepository,
        keys,
        ownerUserId: params.ownerUserId,
      });
      const profile = await store.readProfile(params.principal);
      for (const belief of profile?.beliefs ?? []) {
        if (belief.shredded || !belief.embedding?.length) continue;
        // A PROVENANCE-KEYED belief (one carrying a non-document source, e.g. `finding:<id>`) is never
        // a de-dup candidate. It was written under an explicit subject precisely so content similarity
        // could not overrule its identity, and an assert REPLACES fact, evidenceTier and sources
        // (`ledger.ts` foldEvents) - so letting a later extracted fact coalesce onto a curator's
        // `human-reviewed` ruling would rewrite it as an `engineering-proxy` one. This is the same
        // exclusion the same-run set makes below, from the PERSISTED direction: without both, the
        // collision simply waits for the next session. Replay still coalesces via the explicit
        // subject, which bypasses this set entirely.
        if ((belief.sources ?? []).some(source => !isDocumentSource(source))) continue;
        // A folded belief's id IS its stored subject HMAC (subjects are never kept in plaintext), so it
        // re-asserts with subjectIsHashed to avoid a double-hash that would fork instead of coalesce.
        entries.push({
          subject: belief.id,
          subjectIsHashed: true,
          embedding: belief.embedding,
          // Defaulted, not asserted: a belief with no readable fact (a redacted one, say) yields no
          // figures, so the disagreement check answers "restatement" and de-dup behaves as it always has.
          fact: belief.fact ?? '',
          sources: belief.sources ?? [],
        });
      }
    } catch (error) {
      Logger.warn(
        `[Mementos V2] de-dup profile read failed; facts this run may store as duplicate beliefs: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  };

  return {
    async append(fact) {
      // An EXPLICIT subject IS the belief's identity, so it short-circuits both the derivation and
      // the de-dup search below: the caller has already said which belief this is, and a semantic
      // match could only overrule it onto a different one. It also skips `ensureProfileLoaded`, so
      // such a writer never pays the whole-chain decrypt.
      const explicitSubject = fact.subject?.trim();
      const derivedSubject = explicitSubject || resolveSubject({ fact: fact.summary });
      if (!derivedSubject) return true; // nothing to key on (content-free summary); not a refusal

      let match: DedupEntry | null = null;
      if (!explicitSubject && fact.embedding?.length) {
        await ensureProfileLoaded();
        match = bestDedupMatch(entries, fact.embedding);
      }

      // A near-duplicate that states DIFFERENT figures, from a DIFFERENT document, is a disagreement
      // between two co-equal sources - not a restatement. Coalescing it would assert onto the matched
      // subject and replace that belief, so the lake would keep only whichever document was extracted
      // last (measured: two readings of one metric embed at ~0.99, well over the de-dup threshold).
      // Keep both and let the model weigh them; see `conflict.ts` for why this stops short of calling
      // it a contradiction.
      //
      // Lake only, and that is load-bearing rather than cautious: this seam is shared with personal
      // mementos, where one authority supersedes ITSELF and replacing really is correct. A lake is many
      // co-equal documents. Same code, opposite right answer.
      const preservedSubject =
        match &&
        params.principal.kind === 'lake' &&
        statesDifferentFigures(fact.summary, match.fact) &&
        fromDisjointSources(fact.sources ?? [], match.sources)
          ? figureScopedSubject(derivedSubject, fact.summary)
          : null;
      if (preservedSubject !== null) match = null;
      const freshSubject = preservedSubject ?? derivedSubject;

      const sealed = await appendMemoryEvent(
        memoryLedgerRepository,
        keys,
        params.ownerUserId,
        {
          principal: params.principal,
          kind: 'assert',
          subject: match ? match.subject : freshSubject,
          fact: fact.summary,
          evidenceTier: fact.evidenceTier,
          at: new Date().toISOString(),
          sources: fact.sources,
          embedding: fact.embedding,
        },
        // Carry the matched entry's OWN flag - a match can be an existing belief (id is already the
        // stored HMAC) OR a same-run new belief (its subject is still the plaintext derived one, so it
        // must be hashed here to land on the SAME stored HMAC and coalesce). No match -> a fresh
        // plaintext subject that needs hashing. Forcing `match !== null` would store a same-run new
        // subject as if already hashed and silently fork instead of coalescing.
        { subjectIsHashed: match ? match.subjectIsHashed : false, startedAt }
      );
      // Refused by the shred fence. Return before touching the de-dup set: recording a belief that was
      // never written would make later facts in this run coalesce onto a subject that does not exist.
      if (!sealed) return false;

      // Keep the in-memory set current so a later fact in this run coalesces with this one, exactly as
      // the per-fact profile re-read used to. On a coalesce the assert's embedding wins (mirrors the
      // fold), so update it; a genuinely new belief joins the set under its plaintext derived subject.
      // An explicitly-keyed belief is deliberately NOT tracked: joining the set would make it a
      // coalesce target for a later content-derived fact in this run, and that assert would replace
      // the caller's keyed belief with an extracted one - the precise collision the explicit subject
      // was passed to prevent, just arriving from the other direction.
      if (fact.embedding?.length && !explicitSubject) {
        if (match) {
          match.embedding = fact.embedding;
          match.fact = fact.summary;
          match.sources = fact.sources ?? [];
        } else {
          entries.push({
            subject: freshSubject,
            subjectIsHashed: false,
            embedding: fact.embedding,
            fact: fact.summary,
            sources: fact.sources ?? [],
          });
        }
      }
      return true;
    },
  };
}

/**
 * Write ONE extracted fact into an arbitrary principal's ledger as an `assert` - the single-fact
 * convenience wrapper over `createLedgerAppendSession` (see there for subject-selection and de-dup).
 */
export async function appendFactToLedger(params: {
  principal: Principal;
  /** DEK owner - the user whose key seals this principal's facts at rest. */
  ownerUserId: string;
  summary: string;
  evidenceTier: EvidenceTier;
  sources?: string[];
  embedding?: number[];
  /**
   * When the caller's work began - NOT when it calls this. A single-fact write still has a unit of
   * work around it: the extraction that produced `summary` ran first, and a shred landing during it
   * must refuse this write. See `createLedgerAppendSession`.
   */
  startedAt: Date;
}): Promise<boolean> {
  const session = await createLedgerAppendSession({
    principal: params.principal,
    ownerUserId: params.ownerUserId,
    startedAt: params.startedAt,
  });
  return session.append({
    summary: params.summary,
    evidenceTier: params.evidenceTier,
    sources: params.sources,
    embedding: params.embedding,
  });
}

/**
 * Write one extracted fact into the user's ledger as an `assert`. This is V2's OWN write path - it
 * does not require, read, or produce a V1 memento, which is what lets V1 be switched off (and one day
 * deleted) without memory going deaf.
 *
 * The fact is the LLM's summary; the evidence tier is the lowest (`engineering-proxy`) because a
 * memento is an unverified extraction. The fact and its vector are encrypted at rest under the user's
 * key, so a crypto-shred takes both. Thin user specialization of `appendFactToLedger`.
 */
export async function writeFactToLedger(params: {
  userId: string;
  summary: string;
  sources?: string[];
  embedding?: number[];
  /** When the extraction that produced this fact began - see `appendFactToLedger`. */
  startedAt: Date;
}): Promise<boolean> {
  return appendFactToLedger({
    principal: { kind: 'user', id: params.userId },
    ownerUserId: params.userId,
    summary: params.summary,
    evidenceTier: 'engineering-proxy',
    sources: params.sources,
    embedding: params.embedding,
    startedAt: params.startedAt,
  });
}
