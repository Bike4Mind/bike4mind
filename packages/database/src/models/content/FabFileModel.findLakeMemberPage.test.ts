import { describe, it, expect } from 'vitest';
import { KnowledgeType, type DataLakeMembershipScope } from '@bike4mind/common';
import { FabFile, fabFileRepository } from './FabFileModel';
import { buildSessionSummaryExclusionFilter, isExcludedSessionSummary } from '../../queries/fabFileSearchQuery';
import { setupMongoTest } from '../../__test__/utils';

const CREATOR = 'creator-1';
const OTHER = 'other-1';

const makeFile = (overrides: {
  userId?: string;
  tags?: string[];
  fileName: string;
  deleted?: boolean;
  archived?: boolean;
  pending?: boolean;
  extra?: Record<string, unknown>;
}) =>
  FabFile.create({
    userId: overrides.userId ?? CREATOR,
    fileName: overrides.fileName,
    type: KnowledgeType.TEXT,
    tags: (overrides.tags ?? []).map(name => ({ name })),
    status: overrides.pending ? 'pending' : 'complete',
    ...(overrides.deleted ? { deletedAt: new Date() } : {}),
    ...(overrides.archived ? { archivedAt: new Date() } : {}),
    ...overrides.extra,
  });

const owned: DataLakeMembershipScope = {
  kind: 'owned',
  datalakeTag: 'datalake:books',
  fileTagPrefix: 'books:',
  creatorUserId: CREATOR,
};
const registry: DataLakeMembershipScope = { kind: 'registry', datalakeTag: 'datalake:books', fileTagPrefix: 'books:' };

const names = (page: { data: { fileName: string }[] }) => page.data.map(f => f.fileName).sort();

const seedMembership = async () => {
  await makeFile({ fileName: 'meta.txt', tags: ['datalake:books'] });
  await makeFile({ fileName: 'meta-by-other.txt', tags: ['datalake:books'], userId: OTHER });
  await makeFile({ fileName: 'prefix-owned.txt', tags: ['books:business'] });
  await makeFile({ fileName: 'prefix-stranger.txt', tags: ['books:business'], userId: OTHER });
  await makeFile({ fileName: 'pending.txt', tags: ['datalake:books'], pending: true });
  await makeFile({ fileName: 'deleted.txt', tags: ['datalake:books'], deleted: true });
  await makeFile({ fileName: 'archived.txt', tags: ['datalake:books'], archived: true });
  await makeFile({ fileName: 'other-lake.txt', tags: ['datalake:papers', 'papers:x'] });
  await makeFile({ fileName: 'session.txt', tags: ['datalake:books'], extra: { sessionId: 'session-1' } });
  await makeFile({
    fileName: 'session-curated.txt',
    tags: ['datalake:books', 'curated-notebook'],
    extra: { sessionId: 'session-2' },
  });
};

describe('FabFileRepository.findLakeMemberPage', () => {
  setupMongoTest();

  it('lists live members of an owned lake, anchoring the prefix arm to the creator', async () => {
    await seedMembership();

    const page = await fabFileRepository.findLakeMemberPage(owned, { limit: 50 });

    expect(names(page)).toEqual([
      'meta-by-other.txt',
      'meta.txt',
      'pending.txt',
      'prefix-owned.txt',
      'session-curated.txt',
    ]);
    expect(page.hasMore).toBe(false);
  });

  it('opens the prefix arm to every contributor for a registry lake', async () => {
    await seedMembership();

    const page = await fabFileRepository.findLakeMemberPage(registry, { limit: 50 });

    expect(names(page)).toEqual([
      'meta-by-other.txt',
      'meta.txt',
      'pending.txt',
      'prefix-owned.txt',
      'prefix-stranger.txt',
      'session-curated.txt',
    ]);
  });

  it('pages ascending by id with hasMore false on the last page', async () => {
    for (const n of [1, 2, 3, 4, 5]) await makeFile({ fileName: `f${n}`, tags: ['datalake:books'] });

    const first = await fabFileRepository.findLakeMemberPage(owned, { limit: 2 });
    const second = await fabFileRepository.findLakeMemberPage(owned, { limit: 2, afterId: String(first.data[1].id) });
    const third = await fabFileRepository.findLakeMemberPage(owned, { limit: 2, afterId: String(second.data[1].id) });

    expect([first, second, third].map(p => p.data.map(f => f.fileName))).toEqual([['f1', 'f2'], ['f3', 'f4'], ['f5']]);
    expect([first.hasMore, second.hasMore, third.hasMore]).toEqual([true, true, false]);

    const past = await fabFileRepository.findLakeMemberPage(owned, { limit: 2, afterId: String(third.data[0].id) });
    expect(past).toEqual({ data: [], hasMore: false });
  });

  it('returns an empty page for a malformed afterId', async () => {
    await makeFile({ fileName: 'meta.txt', tags: ['datalake:books'] });

    expect(await fabFileRepository.findLakeMemberPage(owned, { limit: 2, afterId: 'not-an-id' })).toEqual({
      data: [],
      hasMore: false,
    });
  });

  it('projects summary fields and every index-state field, and nothing owner-scoped', async () => {
    const rebuildAt = new Date('2026-01-01T00:00:00Z');
    await makeFile({
      fileName: 'state.txt',
      tags: ['datalake:books'],
      extra: {
        mimeType: 'text/plain',
        fileSize: 42,
        chunkCount: 3,
        vectorizedChunkCount: 1,
        error: 'boom',
        chunkStallReason: 'vectorizePaused',
        notes: 'owner note',
        chunkRebuildRequestedAt: rebuildAt,
      },
    });

    const [row] = (await fabFileRepository.findLakeMemberPage(owned, { limit: 1 })).data;

    // Every IndexStateFile key classifyIngestionStatus reads (services retrievalUnavailable.ts).
    expect(row).toMatchObject({
      fileName: 'state.txt',
      mimeType: 'text/plain',
      fileSize: 42,
      chunkCount: 3,
      vectorizedChunkCount: 1,
      error: 'boom',
      chunkStallReason: 'vectorizePaused',
      notes: 'owner note',
      chunkRebuildRequestedAt: rebuildAt,
    });
    expect(row.id).toBeDefined();
    expect(row.createdAt).toBeDefined();
    expect(row).not.toHaveProperty('userId');
    expect(row).not.toHaveProperty('tags');
  });

  it('lists the same files as the single-lake browse for the same lake', async () => {
    await seedMembership();

    const browse = await fabFileRepository.search(
      CREATOR,
      '',
      {},
      { page: 1, limit: 50 },
      { by: 'createdAt', direction: 'asc' },
      { includeShared: true, lakeMemberships: [owned], restrictToDataLake: true }
    );
    const page = await fabFileRepository.findLakeMemberPage(owned, { limit: 50 });

    expect(names(page)).toEqual(browse.data.map(f => f.fileName).sort());
    expect(page.data).toHaveLength(browse.total);
  });

  it('keeps isExcludedSessionSummary in step with the session-summary filter', async () => {
    await makeFile({ fileName: 'no-session.txt' });
    await makeFile({ fileName: 'null-session.txt', extra: { sessionId: null } });
    await makeFile({ fileName: 'session.txt', tags: ['other'], extra: { sessionId: 'session-1' } });
    await makeFile({ fileName: 'session-curated.txt', tags: ['curated-notebook'], extra: { sessionId: 'session-2' } });
    await makeFile({ fileName: 'empty-session.txt', extra: { sessionId: '' } });
    await makeFile({ fileName: 'session-no-tags.txt', extra: { sessionId: 'session-3', tags: undefined } });
    await makeFile({ fileName: 'session-cased.txt', tags: ['Curated-Notebook'], extra: { sessionId: 'session-4' } });
    await makeFile({ fileName: 'no-session-curated.txt', tags: ['curated-notebook'] });

    const all = await FabFile.find({}).lean();
    const kept = await FabFile.find(buildSessionSummaryExclusionFilter()).lean();

    expect(kept.map(f => f.fileName).sort()).toEqual([
      'no-session-curated.txt',
      'no-session.txt',
      'null-session.txt',
      'session-curated.txt',
    ]);
    expect(
      all
        .filter(f => !isExcludedSessionSummary(f))
        .map(f => f.fileName)
        .sort()
    ).toEqual(kept.map(f => f.fileName).sort());
  });
});
