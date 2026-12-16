import '../../registerMongoosePlugins';
import mongoose, { Model, Schema } from 'mongoose';
import { assertLakeMemoryFenceClear, IMongoDocument, LAKE_MEMORY_PROVENANCE_SOURCE_PREFIXES } from '@bike4mind/common';
import BaseRepository from '@bike4mind/db-core';
import { LakeMemorySourceCoverage } from './LakeMemorySourceCoverageModel';
import { dataLakeRepository } from './DataLakeModel';

const ModelName = 'MemoryLedgerEvent';

/**
 * The persisted append-only ledger for Mementos 2.0. One document per event; a principal's chain is
 * the documents sharing its (principalKind, principalId), ordered by `seq`. Beliefs are NOT stored -
 * they are a pure fold of this ledger, recomputed on read (`@bike4mind/memory` foldEvents).
 *
 * Sealing (the content hash + prev-hash chain) is owned by `@bike4mind/memory` and applied in the
 * app-server layer before an event reaches this model, so this package takes no dependency on the
 * memory core. This model is a dumb, race-safe store of already-sealed events. The string unions
 * below mirror `@bike4mind/memory` (kept in sync by review, like deepAgentTypes' EvidenceTier).
 */

export type MemoryEventKind = 'assert' | 'affirm' | 'retract';
export type MemoryPrincipalKind = 'user' | 'agent' | 'org' | 'system' | 'lake';
export type MemoryEvidenceTier = 'engineering-proxy' | 'engineering-scaled' | 'external-facing' | 'human-reviewed';
export type MemorySalience = 'hot' | 'warm' | 'cold';

const MEMORY_EVENT_KINDS: MemoryEventKind[] = ['assert', 'affirm', 'retract'];
// Exported so the sibling keyring model (MemoryPrincipalKeyModel) reuses this one list instead of
// hand-copying it - the two enums must admit the same kinds or a principal's key and its chain drift.
export const MEMORY_PRINCIPAL_KINDS: MemoryPrincipalKind[] = ['user', 'agent', 'org', 'system', 'lake'];
const MEMORY_EVIDENCE_TIERS: MemoryEvidenceTier[] = [
  'engineering-proxy',
  'engineering-scaled',
  'external-facing',
  'human-reviewed',
];
const MEMORY_SALIENCES: MemorySalience[] = ['hot', 'warm', 'cold'];

export interface IMemoryLedgerEvent extends IMongoDocument {
  // --- scope ---
  /** Whose memory this belongs to (the principal), independent of who authored the event. */
  principalKind: MemoryPrincipalKind;
  // A (principalKind, principalId) is assumed to determine exactly one owner: the keyring's uniqueness
  // ($setOnInsert), shredPrincipalMemory, and the seq index are all owner-blind while reads are
  // owner-scoped. That holds for user/agent/org/system; `lake` is org-shared, so once #1440 gives it a
  // writer this assumption must be revisited (a second caller would share the first's DEK).
  principalId: string;
  /** Access-control scope: the user permitted to read this chain. */
  ownerUserId: string;
  /** Monotonic chain position within (principalKind, principalId); 0 is the genesis event. */
  seq: number;
  // --- sealed event (content-addressed; see @bike4mind/memory) ---
  kind: MemoryEventKind;
  subject: string;
  /** Plaintext fact - only for events written before at-rest encryption; new events use `factCipher`. */
  fact?: string;
  /** AES-GCM ciphertext of the fact (base64), decryptable with the principal's key. */
  factCipher?: string;
  /** Initialization vector for `factCipher` (base64). */
  factIv?: string;
  /** GCM auth tag for `factCipher` (base64). */
  factTag?: string;
  /**
   * AES-GCM ciphertext of the fact's embedding (base64, Float32-packed), under the SAME per-principal
   * key as the fact. Encrypted rather than plaintext because an embedding is a semantic image of the
   * fact that inversion can partially reconstruct - in the clear it would outlive the crypto-shred as
   * a fingerprint of the destroyed content. Cleared by `markShredded` alongside the fact.
   */
  embeddingCipher?: string;
  /** Initialization vector for `embeddingCipher` (base64). */
  embeddingIv?: string;
  /** GCM auth tag for `embeddingCipher` (base64). */
  embeddingTag?: string;
  /**
   * Which model produced the (encrypted) embedding. Plaintext on purpose: it is metadata about the
   * vector, not a semantic image of the fact, so it leaks nothing a shred needs to destroy - and it
   * has to be readable WITHOUT the key in order to decide whether the vector is even worth decrypting.
   *
   * The vector sits outside the chain hash, so it is rewritten in place by `rewriteEmbedding` (the
   * backfill/migration in reembedMementos.ts). The stamp is what tells that migration and every read
   * path which space a vector is in: a vector from another model must be recognisable as such and
   * ignored, or it silently shadows the re-embedded memento twin (see mergeStores) and every cosine
   * becomes cross-space noise.
   */
  embeddingModel?: string;
  evidenceTier?: MemoryEvidenceTier;
  salience?: MemorySalience;
  /** ISO-8601. Part of the content hash, so it is stored verbatim to keep the hash reproducible. */
  at: string;
  sources: string[];
  hash: string;
  prevHash: string | null;
  // --- crypto-shred (see @bike4mind/memory): the chain hashes over `commitment`, not the fact, so
  //     the plaintext `fact` can be removed to honor deletion while the chain still verifies.
  //     Optional so events written before this format read back cleanly. ---
  /** Per-event salt binding the fact into its commitment; not secret. */
  salt?: string;
  /** Salted hash of the fact; what the chain hash actually binds to. */
  commitment?: string;
  /** True once the plaintext fact has been shredded. */
  shredded?: boolean;
}

interface IMemoryLedgerEventModel extends Model<IMemoryLedgerEvent> {}

/** One chain plus its DEK owner; the sort key and keyset cursor of `listPrincipalsNeedingVectors`. */
export type PrincipalCursor = { principalKind: MemoryPrincipalKind; principalId: string; ownerUserId: string };

const MemoryLedgerEventSchema = new Schema<IMemoryLedgerEvent>(
  {
    principalKind: { type: String, enum: MEMORY_PRINCIPAL_KINDS, required: true },
    principalId: { type: String, required: true },
    ownerUserId: { type: String, required: true },
    seq: { type: Number, required: true, min: 0 },
    kind: { type: String, enum: MEMORY_EVENT_KINDS, required: true },
    subject: { type: String, required: true },
    fact: { type: String },
    factCipher: { type: String },
    factIv: { type: String },
    factTag: { type: String },
    embeddingCipher: { type: String },
    embeddingIv: { type: String },
    embeddingTag: { type: String },
    embeddingModel: { type: String },
    evidenceTier: { type: String, enum: MEMORY_EVIDENCE_TIERS },
    salience: { type: String, enum: MEMORY_SALIENCES },
    at: { type: String, required: true },
    sources: { type: [String], default: [] },
    hash: { type: String, required: true },
    prevHash: { type: String, default: null },
    salt: { type: String },
    commitment: { type: String },
    shredded: { type: Boolean },
  },
  { timestamps: true }
);

// --- Indexes ---
// The chain's spine. Unique so two concurrent appends that both compute the same next seq collide
// (duplicate-key 11000) instead of forking the chain - this is what makes append race-safe. Also
// serves the ordered read of a principal's chain.
MemoryLedgerEventSchema.index({ principalKind: 1, principalId: 1, seq: 1 }, { unique: true });
// Owner-scoped ordered read: a caller lists only chains they own (scope isolation, no existence leak).
MemoryLedgerEventSchema.index({ ownerUserId: 1, principalKind: 1, principalId: 1, seq: 1 });
MemoryLedgerEventSchema.index(
  { embeddingIv: 1, principalKind: 1, principalId: 1, ownerUserId: 1 },
  {
    name: 'memory_ledger_vectorless_candidates',
    partialFilterExpression: { kind: { $in: ['assert', 'affirm'] } },
  }
);
MemoryLedgerEventSchema.index(
  { embeddingModel: 1, principalKind: 1, principalId: 1, ownerUserId: 1 },
  {
    name: 'memory_ledger_stale_vector_candidates',
    partialFilterExpression: { kind: { $in: ['assert', 'affirm'] } },
  }
);

// --- Repository ---

/**
 * The owner clause of a chain query. A lake chain is keyed by its principal alone: its `ownerUserId`
 * is a DEK-owner stamp that moves when the lake changes hands, and a caller holding the old owner
 * would otherwise match nothing - a shred would silently leave the facts readable. Every other
 * principal kind stays scoped to its owner, which is what keeps a user's chain invisible to others.
 */
const ownerScope = (principalKind: MemoryPrincipalKind, ownerUserId: string): { ownerUserId?: string } =>
  principalKind === 'lake' ? {} : { ownerUserId };

/** Thrown-free: `tryInsert` returns null on a seq collision so the caller can re-seal and retry. */
class MemoryLedgerRepository extends BaseRepository<IMemoryLedgerEvent> {
  constructor(model: mongoose.Model<IMemoryLedgerEvent>) {
    super(model);
  }

  /**
   * Refuse a lake-chain write while the lake's memory is being moved to a new owner. Read fresh per
   * call, because every writer funnels through here and none may hold a lake document from before
   * the fence was claimed. A principal with no lake row reads as not fenced.
   */
  private async assertLakeWritable(principalKind: MemoryPrincipalKind, principalId: string): Promise<void> {
    if (principalKind !== 'lake') return;
    assertLakeMemoryFenceClear(await dataLakeRepository.getLakeMemoryRehomeAtByTag(principalId));
  }

  /** The head (highest seq) of a principal's chain, or null when the chain is empty. */
  async head(principalKind: MemoryPrincipalKind, principalId: string): Promise<{ hash: string; seq: number } | null> {
    const doc = await this.model
      .findOne({ principalKind, principalId })
      .sort({ seq: -1 })
      .select('hash seq')
      .lean<{ hash: string; seq: number } | null>();
    return doc ? { hash: doc.hash, seq: doc.seq } : null;
  }

  /**
   * Insert one already-sealed event at its `seq`. Returns the stored event, or null when the seq
   * was taken by a concurrent append (unique-index 11000) - the signal for the caller to re-read
   * the head, re-seal onto the new tip, and retry. Any other error propagates.
   */
  async tryInsert(
    event: Omit<IMemoryLedgerEvent, 'id' | 'createdAt' | 'updatedAt'>
  ): Promise<IMemoryLedgerEvent | null> {
    await this.assertLakeWritable(event.principalKind, event.principalId);
    try {
      const created = await this.model.create(event);
      return created.toObject();
    } catch (err) {
      if ((err as { code?: number }).code === 11000) return null;
      throw err;
    }
  }

  /**
   * A principal's chain in order, restricted to `ownerUserId`. A chain the caller does not own
   * comes back empty (indistinguishable from a nonexistent one) so existence never leaks.
   */
  /**
   * The principal's whole chain, in ledger order.
   *
   * `withEmbeddings: false` projects the encrypted vectors OUT, and that option is the difference
   * between a fold that scales and one that does not. An embedding is ~8KB of ciphertext per event and
   * the chain is append-only, so a naive read drags every vector the user has EVER had across the wire
   * - including the ones belonging to beliefs that were later superseded, which the fold decrypts and
   * then throws away. Measured against a remote Mongo: 400 events fold in 6.1s with the vectors and
   * 0.5s without. Fetch the survivors' vectors afterwards with `listEmbeddings` instead.
   */
  async listChain(
    principalKind: MemoryPrincipalKind,
    principalId: string,
    ownerUserId: string,
    options: { withEmbeddings?: boolean } = {}
  ): Promise<IMemoryLedgerEvent[]> {
    const query = this.model
      .find({ principalKind, principalId, ...ownerScope(principalKind, ownerUserId) })
      .sort({ seq: 1 });
    if (options.withEmbeddings === false) {
      query.select('-embeddingCipher -embeddingIv -embeddingTag');
    }
    const docs = await query;
    return docs.map(d => d.toObject());
  }

  /**
   * The encrypted vectors for specific events, by hash - the second half of a two-pass fold. Only the
   * events still backing a LIVE belief need their vector, and after subject coalescing that is a small
   * fraction of the chain.
   */
  async listEmbeddings(
    principalKind: MemoryPrincipalKind,
    principalId: string,
    ownerUserId: string,
    hashes: string[]
  ): Promise<IMemoryLedgerEvent[]> {
    if (hashes.length === 0) return [];
    const docs = await this.model
      .find({
        principalKind,
        principalId,
        ...ownerScope(principalKind, ownerUserId),
        hash: { $in: hashes },
        embeddingCipher: { $nin: [null, ''] },
      })
      .select('hash embeddingCipher embeddingIv embeddingTag embeddingModel');
    return docs.map(d => d.toObject());
  }

  /** Hashes of the events that carry a full vector - presence only, so a caller can tell without shipping it. */
  async listHashesWithEmbedding(
    principalKind: MemoryPrincipalKind,
    principalId: string,
    ownerUserId: string
  ): Promise<string[]> {
    const docs = await this.model
      .find({
        principalKind,
        principalId,
        ...ownerScope(principalKind, ownerUserId),
        embeddingCipher: { $nin: [null, ''] },
        embeddingIv: { $nin: [null, ''] },
        embeddingTag: { $nin: [null, ''] },
      })
      .select('hash');
    return docs.map(d => d.hash);
  }

  /**
   * Re-write one event's encrypted vector in place, with its new space stamp.
   *
   * Safe on an append-only, tamper-evident ledger ONLY because the embedding is deliberately excluded
   * from the chain hash (see `chainCanonical` in @bike4mind/memory): it is DERIVED from the fact, not a
   * claim about it, so it is recomputable and droppable without `verifyChain` ever noticing. The fact's
   * commitment - the thing the chain actually binds - is untouched here.
   *
   * Cipher and stamp move TOGETHER, so a crash can never leave an event whose vector is in one space
   * while its label claims another. That state would be worse than the un-migrated one, because the
   * read paths would trust it.
   */
  async rewriteEmbedding(
    principalKind: MemoryPrincipalKind,
    principalId: string,
    ownerUserId: string,
    hash: string,
    embedding: { cipher: string; iv: string; tag: string; model: string }
  ): Promise<number> {
    await this.assertLakeWritable(principalKind, principalId);
    const res = await this.model.updateOne(
      // Keyed by the event's chain HASH, not its _id: the hash is what uniquely identifies an event in
      // the chain, and it is the field that actually comes back from a lean read. Scoped to the
      // principal as well, so a caller cannot rewrite someone else's vector by guessing a hash.
      // Never onto a shredded event: a per-subject or per-source shred keeps the DEK, so a rewrite that
      // races in after it would put back a readable semantic image of the destroyed fact.
      { principalKind, principalId, ...ownerScope(principalKind, ownerUserId), hash, shredded: { $ne: true } },
      {
        $set: {
          embeddingCipher: embedding.cipher,
          embeddingIv: embedding.iv,
          embeddingTag: embedding.tag,
          embeddingModel: embedding.model,
        },
      }
    );
    return res.modifiedCount ?? 0;
  }

  /**
   * Distinct chains holding at least one surviving, non-retract event with a fact whose vector is
   * missing or not stamped `currentSpaceId`, sorted by (kind, id, owner) and paged by keyset `after`.
   * Found from the data rather than a fixed list of kinds, so a principal kind gains coverage the
   * moment it gains a writer.
   */
  async listPrincipalsNeedingVectors(
    currentSpaceId: string,
    opts: { after?: PrincipalCursor; limit: number }
  ): Promise<PrincipalCursor[]> {
    const { after } = opts;
    const commonMatch: Record<string, unknown>[] = [
      { shredded: { $ne: true }, kind: { $in: ['assert', 'affirm'] } },
      { $or: [{ factCipher: { $nin: [null, ''] } }, { fact: { $nin: [null, ''] } }] },
    ];
    if (after) {
      commonMatch.push({
        $or: [
          { principalKind: { $gt: after.principalKind } },
          { principalKind: after.principalKind, principalId: { $gt: after.principalId } },
          {
            principalKind: after.principalKind,
            principalId: after.principalId,
            ownerUserId: { $gt: after.ownerUserId },
          },
        ],
      });
    }
    const page = (vectorMatch: Record<string, unknown>) =>
      this.model.aggregate<{ _id: PrincipalCursor }>([
        { $match: { $and: [...commonMatch, vectorMatch] } },
        // Ciphertext out before the group - see aggregateLakeMemoryCoverage for the measured cost.
        { $project: { _id: 0, principalKind: 1, principalId: 1, ownerUserId: 1 } },
        {
          $group: {
            _id: { principalKind: '$principalKind', principalId: '$principalId', ownerUserId: '$ownerUserId' },
          },
        },
        { $sort: { '_id.principalKind': 1, '_id.principalId': 1, '_id.ownerUserId': 1 } },
        { $limit: opts.limit },
      ]);

    // DocumentDB has no $unionWith, so keep the two selective index scans separate and merge their
    // bounded pages. A row may occur in both arms and is deduplicated by the full principal key.
    const [vectorless, stale] = await Promise.all([
      page({ embeddingIv: { $in: [null, ''] }, embeddingCipher: { $in: [null, ''] } }),
      page({ embeddingModel: { $ne: currentSpaceId } }),
    ]);
    const principals = new Map<string, PrincipalCursor>();
    for (const row of [...vectorless, ...stale]) principals.set(JSON.stringify(row._id), row._id);
    const compare = (left: PrincipalCursor, right: PrincipalCursor) => {
      for (const key of ['principalKind', 'principalId', 'ownerUserId'] as const) {
        const order = Buffer.compare(Buffer.from(left[key]), Buffer.from(right[key]));
        if (order !== 0) return order;
      }
      return 0;
    };
    return [...principals.values()].sort(compare).slice(0, opts.limit);
  }

  /**
   * Mark a principal's whole chain shredded and remove every fact payload (plaintext and
   * ciphertext). Belt-and-suspenders to destroying the key: the key alone makes ciphertext
   * unreadable, but clearing the payloads reclaims space and makes the shred explicit. The
   * commitments, hashes, and links are untouched, so the chain still verifies. Returns the count of
   * events affected.
   */
  async markShredded(principalKind: MemoryPrincipalKind, principalId: string, ownerUserId: string): Promise<number> {
    if (principalKind === 'lake') await LakeMemorySourceCoverage.deleteMany({ datalakeTag: principalId });
    const res = await this.model.updateMany(
      { principalKind, principalId, ...ownerScope(principalKind, ownerUserId) },
      SHRED_UPDATE
    );
    return res.modifiedCount ?? 0;
  }

  /**
   * Shred ONE belief: every event carrying the given `subject`. Same payload removal as markShredded,
   * but scoped, and deliberately WITHOUT destroying the principal's key - the key stays so the user's
   * OTHER beliefs remain readable. Removing this subject's ciphertext is what makes the one fact
   * irrecoverable. This is the "delete this memory" action behind the V2 memory dashboard.
   *
   * `subject` is the belief's id as folded (the stored HMAC), so it matches the persisted `subject`
   * directly - do NOT hash it again.
   */
  async markSubjectShredded(
    principalKind: MemoryPrincipalKind,
    principalId: string,
    ownerUserId: string,
    subject: string
  ): Promise<number> {
    await this.assertLakeWritable(principalKind, principalId);
    const res = await this.model.updateMany(
      { principalKind, principalId, ...ownerScope(principalKind, ownerUserId), subject },
      SHRED_UPDATE
    );
    return res.modifiedCount ?? 0;
  }

  /**
   * Coverage over a principal's SURVIVING chain, for lake-memory health: when it was last
   * written, how many distinct beliefs it holds, and how many distinct source documents contributed
   * to it. `shredded: { $ne: true }` is REQUIRED - a shred is an in-place update (SHRED_UPDATE below),
   * not a delete, so without the filter a purged profile would report as fully present. `shredded` is
   * in neither index above, so this scan is bounded by the (principalKind, principalId) prefix but is
   * NOT index-covered on the shred filter itself; `$project` keeps the ~8KB-per-event embedding
   * ciphertext out of the pipeline before it groups - measured at 6.1s vs 0.5s over 400 events with
   * vs without (see `listChain`).
   *
   * `subject` is unencrypted but TOKENIZED (an HMAC, not readable text) and `sources` is cleartext
   * (see the field docs above), so a distinct count/union of either is safe to return over an
   * otherwise-encrypted chain.
   */
  async aggregateLakeMemoryCoverage(
    principalKind: MemoryPrincipalKind,
    principalId: string,
    ownerUserId: string
  ): Promise<{ lastBuiltAt: string | null; factCount: number; sourceDocumentCount: number }> {
    const [row] = await this.model.aggregate<{
      lastBuiltAt: string | null;
      factCount: number;
      sourceDocumentCount: number;
    }>([
      { $match: { principalKind, principalId, ...ownerScope(principalKind, ownerUserId), shredded: { $ne: true } } },
      { $project: { _id: 0, subject: 1, sources: 1, at: 1 } },
      {
        $group: {
          _id: null,
          lastBuiltAt: { $max: '$at' },
          subjects: { $addToSet: '$subject' },
          sourcesArrays: { $push: '$sources' },
        },
      },
      {
        $project: {
          _id: 0,
          lastBuiltAt: 1,
          factCount: { $size: '$subjects' },
          sourceDocumentCount: {
            $size: {
              // DOCUMENTS only. A `sources` entry may also be provenance - a curator-resolution
              // belief names the finding it was decided on (#3049) - and counting those here would
              // silently inflate a number the lake-memory health card shows as "source documents".
              // Prefix test rather than a FabFile lookup: this runs over the whole chain, and the
              // prefix is the contract. Built by mapping the SAME exported prefix list that
              // `isDocumentSource` derives from, so a new provenance prefix reaches both at once
              // instead of leaving this pipeline counting it as a document.
              $filter: {
                input: {
                  $reduce: { input: '$sourcesArrays', initialValue: [], in: { $setUnion: ['$$value', '$$this'] } },
                },
                cond: {
                  $and: LAKE_MEMORY_PROVENANCE_SOURCE_PREFIXES.map(prefix => ({
                    $ne: [{ $indexOfCP: ['$$this', prefix] }, 0],
                  })),
                },
              },
            },
          },
        },
      },
    ]);
    return row ?? { lastBuiltAt: null, factCount: 0, sourceDocumentCount: 0 };
  }

  /**
   * Every principalId with a SURVIVING (non-shredded) chain of the given kind. For the
   * backfill migration: which lakes already have a real memory profile, derived from the ledger
   * rather than from `lakeMemoryExtractionAt` (a concurrency lease, not a completion stamp - its
   * steady state on a successfully-built lake is `null`).
   */
  async distinctSurvivingPrincipalIds(principalKind: MemoryPrincipalKind): Promise<string[]> {
    return this.model.distinct('principalId', { principalKind, shredded: { $ne: true } });
  }

  /**
   * Shred every event EXTRACTED FROM one source document - the per-document counterpart of
   * markShredded, scoped by the `sources` entry that extraction stamps on each fact.
   *
   * This is what makes destroying a lake document reach the beliefs it produced. The principal's
   * key stays: other documents' facts on the same lake chain must remain readable, so removing this
   * source's ciphertext is what makes these facts irrecoverable. Same payload removal as the other
   * two shreds, so the chain still verifies.
   */
  async markSourceShredded(
    principalKind: MemoryPrincipalKind,
    principalId: string,
    ownerUserId: string,
    source: string
  ): Promise<number> {
    await this.assertLakeWritable(principalKind, principalId);
    if (principalKind === 'lake')
      await LakeMemorySourceCoverage.deleteMany({ datalakeTag: principalId, fabFileId: source });
    const res = await this.model.updateMany(
      { principalKind, principalId, ...ownerScope(principalKind, ownerUserId), sources: source },
      SHRED_UPDATE
    );
    return res.modifiedCount ?? 0;
  }

  /**
   * Re-point every event of one principal's chain to `ownerUserId`, whatever owner each row carries
   * now, so a straggler under any old owner moves too. Idempotent. The chain hash and the cipher
   * carry no owner, so this breaks neither `verifyChain` nor decryption once every row has moved.
   */
  async reassignPrincipalOwner(
    principalKind: MemoryPrincipalKind,
    principalId: string,
    ownerUserId: string
  ): Promise<number> {
    if (!principalId) throw new Error('reassignPrincipalOwner requires a principalId');
    const res = await this.model.updateMany(
      { principalKind, principalId, ownerUserId: { $ne: ownerUserId } },
      { $set: { ownerUserId } },
      { runValidators: true }
    );
    return res.modifiedCount ?? 0;
  }

  /** Events of a principal's chain stamped with `ownerUserId`; equals `head.seq + 1` once a chain is whole. */
  async countOwnedBy(principalKind: MemoryPrincipalKind, principalId: string, ownerUserId: string): Promise<number> {
    return this.model.countDocuments({ principalKind, principalId, ownerUserId });
  }
}

/**
 * The shred payload, shared by whole-principal and per-subject shred so they cannot drift. Marks the
 * event shredded and removes every recoverable trace of the fact:
 *  - the fact (plaintext + ciphertext + IV + tag),
 *  - the embedding (a semantic image of the same content - leaving it lets inversion partially
 *    reconstruct what was destroyed),
 *  - the salt (commitment = sha256(salt + fact) with plaintext salt lets a guessed low-entropy fact be
 *    confirmed offline from a backup; salt is unused for chain verification once the fact is gone).
 * The commitment, hash, and links are untouched, so verifyChain still passes.
 */
const SHRED_UPDATE = {
  $set: { shredded: true },
  $unset: {
    fact: '',
    factCipher: '',
    factIv: '',
    factTag: '',
    salt: '',
    embeddingCipher: '',
    embeddingIv: '',
    embeddingTag: '',
    embeddingModel: '',
  },
} as const;

// --- Model & Export ---

const MemoryLedgerEventModel: IMemoryLedgerEventModel =
  (mongoose.models[ModelName] as IMemoryLedgerEventModel) ||
  mongoose.model<IMemoryLedgerEvent, IMemoryLedgerEventModel>(ModelName, MemoryLedgerEventSchema);

export const memoryLedgerRepository = new MemoryLedgerRepository(MemoryLedgerEventModel);

export default MemoryLedgerEventModel;
