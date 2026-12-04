import { beforeEach, describe, it, expect, vi } from 'vitest';
import type { CreateDataLakeProposalInput } from '@bike4mind/common';
import { dataLakeProposalRepository as repo, DataLakeProposalModel } from './DataLakeProposalModel';
import { setupMongoTest } from '../../__test__/utils';

const input = (overrides: Partial<CreateDataLakeProposalInput> = {}): CreateDataLakeProposalInput => ({
  dataLakeId: 'lake-1',
  sourceUrl: 'https://example.com/report',
  canonicalSourceKey: 'https://example.com/report',
  title: 'Quarterly report',
  excerpt: 'a sample of the source text',
  textHash: 'hash-a',
  proposedTags: ['finance'],
  confidence: 0.6,
  rationale: 'covers the quarterly filings the lake tracks',
  provenance: { producer: 'research_run', runId: 'run-1', retrievedAt: new Date('2026-08-01T00:00:00Z') },
  ...overrides,
});

const review = (overrides: Record<string, unknown> = {}) => ({
  status: 'approved' as const,
  reviewedByUserId: 'reviewer-1',
  reviewedAt: new Date('2026-08-02T00:00:00Z'),
  ...overrides,
});

/**
 * Unwraps the create result for the tests that only care about the row. Throws rather than returning
 * a union so a lost race in a test that did not intend one fails loudly at the call site.
 */
const create = async (overrides: Partial<CreateDataLakeProposalInput> = {}) => {
  const result = await repo.createProposal(input(overrides));
  if (!result.created) throw new Error(`expected a fresh row, lost the race to ${result.pendingProposalId}`);
  return result.proposal;
};

describe('DataLakeProposalRepository', () => {
  setupMongoTest();

  // setupMongoTest drops the whole database between tests, and indexes go with it - so the
  // pending-uniqueness constraint has to be rebuilt per test rather than once in beforeAll, or every
  // test after the first would run without the constraint it is asserting on.
  beforeEach(async () => {
    await DataLakeProposalModel.ensureIndexes();
  });

  it('declares the admitted-file index as partial on a string pointer, not sparse', async () => {
    const indexes = await DataLakeProposalModel.collection.indexes();
    const index = indexes.find(i => JSON.stringify(i.key) === JSON.stringify({ dataLakeId: 1, admittedFabFileId: 1 }));
    expect(index?.partialFilterExpression).toEqual({ admittedFabFileId: { $type: 'string' } });
    expect(index?.sparse).toBeUndefined();
  });

  describe('countDecisionsByHost', () => {
    const rule = async (
      url: string,
      status: 'approved' | 'declined',
      overrides: Partial<CreateDataLakeProposalInput> = {}
    ) => {
      const row = await create({ sourceUrl: url, canonicalSourceKey: url, ...overrides });
      await repo.claimForReview(row.id, review({ status }));
    };

    it('counts approved and declined research proposals per host, merging www and case', async () => {
      await rule('https://medium.com/a', 'declined');
      await rule('https://www.Medium.com/b', 'declined');
      await rule('https://user:pw@medium.com:8443/c?x=1', 'approved');
      await rule('https://other.org/a', 'approved');

      expect(await repo.countDecisionsByHost('lake-1')).toEqual({
        'medium.com': { approved: 1, declined: 2 },
        'other.org': { approved: 1, declined: 0 },
      });
    });

    it('ignores pending rows, other lakes, other producers and rule-admitted rows', async () => {
      await create({ sourceUrl: 'https://pending.com/a', canonicalSourceKey: 'https://pending.com/a' });
      await rule('https://elsewhere.com/a', 'declined', { dataLakeId: 'lake-2' });
      await rule('https://manual.com/a', 'declined', {
        provenance: { producer: 'manual', retrievedAt: new Date('2026-08-01T00:00:00Z') },
      });
      await rule('https://auto.com/a', 'approved', {});
      await DataLakeProposalModel.updateOne(
        { sourceUrl: 'https://auto.com/a' },
        { $set: { autoAdmission: { configId: 'config-1', trustedDomain: 'auto.com' } } }
      );

      expect(await repo.countDecisionsByHost('lake-1')).toEqual({});
    });
  });

  it('creates every proposal pending, whatever a caller hoped for', async () => {
    const created = await create();

    expect(created.status).toBe('pending');
    expect(created.reviewedByUserId).toBeNull();
    expect(created.admittedFabFileId).toBeNull();
  });

  it('admits only ONE pending row per source per lake, so a concurrent run cannot double-enter', async () => {
    // Fired together, not sequentially: a sequential pair would pass even without the index, because
    // proposeDataLakeContent's preceding read would see the first row. The index is what holds when
    // two overlapping producer runs interleave their read and their write.
    const [first, second] = await Promise.all([repo.createProposal(input()), repo.createProposal(input())]);

    const created = [first, second].filter(r => r.created);
    const lost = [first, second].filter(r => !r.created);
    expect(created).toHaveLength(1);
    expect(lost).toHaveLength(1);
    // The loser is pointed at the winner, which is what lets the caller answer duplicate_pending.
    expect(lost[0]).toEqual({
      created: false,
      pendingProposalId: (created[0] as { proposal: { id: string } }).proposal.id,
    });
    expect(await repo.listByLake('lake-1', { status: 'pending' })).toHaveLength(1);
  });

  // The retry branch: the first insert collides, but by the time we look for the winner it has been
  // reviewed, so the pending slot is free and this candidate is an unanswered question again. The spy
  // only controls the INTERLEAVING - the collision and the retry both run against real Mongo.
  it('retries the insert when the colliding winner was reviewed in between', async () => {
    const winner = await create();
    const findOne = vi.spyOn(DataLakeProposalModel, 'findOne').mockImplementationOnce((async () => {
      // Stand in for "another reviewer ruled on it in that instant", which frees the partial index.
      await repo.claimForReview(winner.id, review());
      return null;
    }) as never);

    const retried = await repo.createProposal(input({ textHash: 'hash-b' }));

    expect(findOne).toHaveBeenCalledTimes(1);
    expect(retried.created).toBe(true);
    // Two rows for the source now: the approved winner and the freshly inserted candidate.
    expect(await repo.listByLake('lake-1')).toHaveLength(2);
    findOne.mockRestore();
  });

  it('surfaces a second collision rather than looping', async () => {
    await create();
    // Winner still pending on both attempts, but reported absent - so the retry collides too. A third
    // writer is a raw duplicate-key error by design, not an unbounded retry.
    const findOne = vi.spyOn(DataLakeProposalModel, 'findOne').mockResolvedValueOnce(null as never);

    await expect(repo.createProposal(input({ textHash: 'hash-b' }))).rejects.toMatchObject({ code: 11000 });

    findOne.mockRestore();
  });

  it('still allows a re-proposal once the prior row is terminal - the tombstone does not hold the key', async () => {
    const declined = await create();
    await repo.claimForReview(declined.id, review({ status: 'declined', declineReason: 'paywalled' }));

    // The whole point of the PARTIAL filter: a terminal row must not occupy the pending slot, or the
    // changed-text re-proposal rule could never fire.
    const reproposed = await repo.createProposal(input({ textHash: 'hash-b' }));

    expect(reproposed.created).toBe(true);
    expect(await repo.listByLake('lake-1')).toHaveLength(2);
  });

  it('pages by keyset without skipping or repeating rows that share a createdAt', async () => {
    const ids: string[] = [];
    for (const n of ['a', 'b', 'c', 'd', 'e']) {
      ids.push((await create({ canonicalSourceKey: `https://example.com/${n}`, textHash: `hash-${n}` })).id);
    }
    await DataLakeProposalModel.collection.updateMany(
      { dataLakeId: 'lake-1' },
      { $set: { createdAt: new Date('2026-01-01T00:00:00.000Z') } }
    );

    const seen: string[] = [];
    let after: { createdAt: Date; id: string } | undefined;
    for (let page = 0; page < 5; page++) {
      const rows = await repo.listByLake('lake-1', { status: 'pending', limit: 2, after });
      seen.push(...rows.map(r => r.id));
      if (rows.length < 2) break;
      after = { createdAt: rows[rows.length - 1].createdAt, id: rows[rows.length - 1].id };
    }

    expect(seen).toEqual([...ids].sort().reverse());
  });

  it('lets the same source be pending in two different lakes at once', async () => {
    expect((await repo.createProposal(input())).created).toBe(true);
    expect((await repo.createProposal(input({ dataLakeId: 'lake-2' }))).created).toBe(true);
  });

  it('returns the LATEST row for a source, so an older ruling never decides', async () => {
    const first = await create();
    await repo.claimForReview(first.id, review({ status: 'declined', declineReason: 'paywalled' }));
    const second = await create({ textHash: 'hash-b' });

    const latest = await repo.findLatestBySourceKey('lake-1', 'https://example.com/report');

    expect(latest?.id).toBe(second.id);
    expect(latest?.status).toBe('pending');
  });

  it('scopes the source lookup to one lake', async () => {
    await create();

    expect(await repo.findLatestBySourceKey('lake-2', 'https://example.com/report')).toBeNull();
  });

  it('claims a pending proposal exactly once - the second reviewer gets nothing', async () => {
    const created = await create();

    const first = await repo.claimForReview(created.id, review());
    const second = await repo.claimForReview(created.id, review({ reviewedByUserId: 'reviewer-2' }));

    expect(first?.status).toBe('approved');
    expect(first?.reviewedByUserId).toBe('reviewer-1');
    expect(second).toBeNull();
  });

  it('strips the declined material but keeps the tombstone and its fingerprint', async () => {
    const created = await create();

    const declined = await repo.claimForReview(created.id, review({ status: 'declined', declineReason: 'paywalled' }));

    expect(declined?.excerpt).toBeNull();
    expect(declined?.rationale).toBeNull();
    // The identity, the reason, the reviewer and the hash all survive - a hash is not the material,
    // and it is what detects this source coming back materially changed.
    expect(declined?.canonicalSourceKey).toBe('https://example.com/report');
    expect(declined?.declineReason).toBe('paywalled');
    expect(declined?.reviewedByUserId).toBe('reviewer-1');
    expect(declined?.textHash).toBe('hash-a');
  });

  it('keeps the excerpt on an approval - only a decline strips it', async () => {
    const created = await create();

    const approved = await repo.claimForReview(created.id, review());

    expect(approved?.excerpt).toBe('a sample of the source text');
  });

  it('records the admitted file against the approval', async () => {
    const created = await create();
    await repo.claimForReview(created.id, review());

    await repo.recordAdmission(created.id, 'file-9');

    const stored = await DataLakeProposalModel.findById(created.id);
    expect(stored?.admittedFabFileId).toBe('file-9');
  });

  it('returns a claimed proposal to the queue with its reviewer stamp cleared', async () => {
    const created = await create();
    await repo.claimForReview(created.id, review());

    await repo.releaseClaim(created.id);

    const stored = await DataLakeProposalModel.findById(created.id);
    expect(stored?.status).toBe('pending');
    expect(stored?.reviewedByUserId).toBeNull();
    expect(stored?.reviewedAt).toBeNull();
    // Claimable again - a failed admission must not strand the row.
    expect(await repo.claimForReview(created.id, review())).not.toBeNull();
  });

  it('claims for a rule with no reviewer and records the matched site', async () => {
    const created = await create();

    const claimed = await repo.claimForReview(
      created.id,
      review({ reviewedByUserId: null, autoAdmission: { configId: 'cfg-1' } })
    );
    await repo.recordAdmission(created.id, 'file-9', 'example.com');

    expect(claimed?.reviewedByUserId).toBeNull();
    const stored = await DataLakeProposalModel.findById(created.id).lean();
    expect(stored?.autoAdmission).toEqual({ configId: 'cfg-1', trustedDomain: 'example.com' });
    expect(stored?.admittedFabFileId).toBe('file-9');
  });

  it('clears autoAdmission when a rule claim is released', async () => {
    const created = await create();
    await repo.claimForReview(created.id, review({ reviewedByUserId: null, autoAdmission: { configId: 'cfg-1' } }));

    await repo.releaseClaim(created.id);

    const stored = await DataLakeProposalModel.findById(created.id).lean();
    expect(stored?.status).toBe('pending');
    expect(stored?.autoAdmission).toBeUndefined();
  });

  it('finds a declined row by text hash within one lake only', async () => {
    const declined = await create();
    await repo.claimForReview(declined.id, review({ status: 'declined' }));

    expect(await repo.hasDeclinedWithTextHash('lake-1', 'hash-a')).toBe(true);
    expect(await repo.hasDeclinedWithTextHash('lake-2', 'hash-a')).toBe(false);
    expect(await repo.hasDeclinedWithTextHash('lake-1', 'hash-other')).toBe(false);
  });

  it('finds an approved row for a source key, excluding the row asked about', async () => {
    const approved = await create();
    await repo.claimForReview(approved.id, review());

    expect(await repo.hasApprovedForSourceKey('lake-1', 'https://example.com/report', '64b000000000000000000001')).toBe(
      true
    );
    expect(await repo.hasApprovedForSourceKey('lake-1', 'https://example.com/report', approved.id)).toBe(false);
    expect(await repo.hasApprovedForSourceKey('lake-2', 'https://example.com/report', '64b000000000000000000001')).toBe(
      false
    );
  });

  it('leaves a released claim alone when a fresh proposal already holds the pending slot', async () => {
    const approved = await create();
    await repo.claimForReview(approved.id, review());
    // The materially-changed re-proposal a producer can land while an approval is still admitting.
    const fresh = await create({ textHash: 'hash-b' });

    // Must not throw: releaseClaim runs inside approveDataLakeProposal's catch, where a duplicate-key
    // throw would mask the admission error that is the one worth reporting.
    await expect(repo.releaseClaim(approved.id)).resolves.toBeUndefined();

    const stored = await DataLakeProposalModel.findById(approved.id);
    expect(stored?.status).toBe('approved');
    expect((await repo.listByLake('lake-1', { status: 'pending' })).map(p => p.id)).toEqual([fresh.id]);
  });

  it('restores a declined proposal to pending, marked as previously declined', async () => {
    const created = await create();
    await repo.claimForReview(created.id, review({ status: 'declined', declineReason: 'paywalled' }));

    const result = await repo.restoreDeclined(created.id);

    expect(result.restored).toBe(true);
    const stored = await DataLakeProposalModel.findById(created.id);
    expect(stored?.status).toBe('pending');
    expect(stored?.priorDisposition).toBe('declined');
    expect(stored?.reviewedByUserId).toBeNull();
    expect(stored?.declineReason).toBeNull();
    // The decline stripped the material, and a restore does not bring it back.
    expect(stored?.excerpt).toBeNull();
  });

  it('keeps an existing prior disposition when restoring', async () => {
    const created = await create({ priorDisposition: 'approved' });
    await repo.claimForReview(created.id, review({ status: 'declined' }));

    await repo.restoreDeclined(created.id);

    expect((await DataLakeProposalModel.findById(created.id))?.priorDisposition).toBe('approved');
  });

  it('restores only a declined proposal', async () => {
    const created = await create();

    expect(await repo.restoreDeclined(created.id)).toEqual({ restored: false, reason: 'not_declined' });
  });

  it('refuses to restore a tombstone whose source already has a pending proposal', async () => {
    const declined = await create();
    await repo.claimForReview(declined.id, review({ status: 'declined' }));
    await create({ textHash: 'hash-b' });

    expect(await repo.restoreDeclined(declined.id)).toEqual({ restored: false, reason: 'pending_exists' });
    expect((await DataLakeProposalModel.findById(declined.id))?.status).toBe('declined');
  });

  it('unapproves an approved proposal back to pending, clearing the file and auto-admission', async () => {
    const created = await create();
    await repo.claimForReview(created.id, review());
    await repo.recordAdmission(created.id, 'file-1', 'example.com');

    const result = await repo.unapprove(created.id);

    expect(result.unapproved).toBe(true);
    const stored = await DataLakeProposalModel.findById(created.id);
    expect(stored?.status).toBe('pending');
    expect(stored?.priorDisposition).toBe('approved');
    expect(stored?.reviewedByUserId).toBeNull();
    expect(stored?.admittedFabFileId).toBeNull();
    expect(stored?.autoAdmission ?? null).toBeNull();
    if (result.unapproved) expect(result.previous.admittedFabFileId).toBe('file-1');
  });

  it('unapproves only an approved proposal', async () => {
    const created = await create();

    expect(await repo.unapprove(created.id)).toEqual({ unapproved: false, reason: 'not_approved' });
  });

  it('refuses to unapprove when a pending row for the same source appeared meanwhile', async () => {
    const approved = await create();
    await repo.claimForReview(approved.id, review());
    await create({ textHash: 'hash-b' });

    expect(await repo.unapprove(approved.id)).toEqual({ unapproved: false, reason: 'pending_exists' });
    expect((await DataLakeProposalModel.findById(approved.id))?.status).toBe('approved');
  });

  it('rolls an unapprove back to the approved row it came from', async () => {
    const created = await create();
    await repo.claimForReview(created.id, review());
    await repo.recordAdmission(created.id, 'file-1');
    const result = await repo.unapprove(created.id);
    if (!result.unapproved) throw new Error('expected unapprove to apply');

    await repo.rollbackUnapprove(result.previous);

    const stored = await DataLakeProposalModel.findById(created.id);
    expect(stored?.status).toBe('approved');
    expect(stored?.admittedFabFileId).toBe('file-1');
    expect(stored?.reviewedByUserId).toBe('reviewer-1');
  });

  it('lists a lake queue newest first, and narrows by status', async () => {
    // Explicit, distinct createdAt values: two back-to-back inserts can land in the same millisecond,
    // which leaves `sort({ createdAt: -1 })` free to order them either way and the assertion below
    // flaky rather than wrong. createdAt is immutable, so without `overwriteImmutable` mongoose strips
    // the $set silently and the ordering is left to that same-millisecond tie.
    const older = await create({ canonicalSourceKey: 'https://example.com/a' });
    const newer = await create({ canonicalSourceKey: 'https://example.com/b' });
    await DataLakeProposalModel.updateOne(
      { _id: older.id },
      { $set: { createdAt: new Date('2026-08-01') } },
      { overwriteImmutable: true }
    );
    await DataLakeProposalModel.updateOne(
      { _id: newer.id },
      { $set: { createdAt: new Date('2026-08-02') } },
      { overwriteImmutable: true }
    );
    expect((await DataLakeProposalModel.findById(older.id))?.createdAt).toEqual(new Date('2026-08-01'));
    await repo.claimForReview(older.id, review({ status: 'declined' }));

    const all = await repo.listByLake('lake-1');
    const pending = await repo.listByLake('lake-1', { status: 'pending' });

    expect(all.map(p => p.id)).toEqual([newer.id, older.id]);
    expect(pending.map(p => p.id)).toEqual([newer.id]);
  });

  it('drops a deleted lake queue without touching another lake', async () => {
    await create();
    await create({ dataLakeId: 'lake-2' });

    expect(await repo.deleteForLake('lake-1')).toBe(1);
    expect(await repo.listByLake('lake-1')).toHaveLength(0);
    expect(await repo.listByLake('lake-2')).toHaveLength(1);
  });
  it('keeps the feed url on provenance through a save, and defaults it to null for a search proposal', async () => {
    const fromFeed = await create({
      provenance: {
        producer: 'research_run',
        runId: 'run-1',
        feedUrl: 'https://example.com/feed.xml',
        retrievedAt: new Date('2026-08-01T00:00:00Z'),
      },
    });
    const fromSearch = await create({
      sourceUrl: 'https://example.com/other',
      canonicalSourceKey: 'example.com/other',
    });

    expect(fromFeed.provenance.feedUrl).toBe('https://example.com/feed.xml');
    expect(fromSearch.provenance.feedUrl).toBeNull();
    const reread = await repo.listByLake('lake-1');
    expect(reread.find(p => p.id === fromFeed.id)?.provenance.feedUrl).toBe('https://example.com/feed.xml');
  });

  it('keeps a review reason through a save, and leaves it absent otherwise', async () => {
    const retrievedAt = new Date('2026-08-01T00:00:00Z');
    const flagged = await create({
      provenance: {
        producer: 'research_run',
        retrievedAt,
        reviewReason: { kind: 'rule_match', conditions: ['About sports'] },
      },
    });
    const failed = await create({
      canonicalSourceKey: 'https://example.com/other',
      provenance: { producer: 'research_run', retrievedAt, reviewReason: { kind: 'rule_check_failed' } },
    });
    const plain = await create({ canonicalSourceKey: 'https://example.com/plain' });

    const rows = await repo.listByLake('lake-1');
    const byId = (id: string) => rows.find(p => p.id === id)?.provenance;
    expect(byId(flagged.id)?.reviewReason).toEqual({ kind: 'rule_match', conditions: ['About sports'] });
    expect(byId(failed.id)?.reviewReason).toEqual({ kind: 'rule_check_failed' });
    expect(byId(plain.id)?.reviewReason).toBeUndefined();
  });
});
