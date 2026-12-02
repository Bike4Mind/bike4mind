// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

const model = vi.hoisted(() => ({
  find: vi.fn(),
  create: vi.fn(),
  findById: vi.fn(),
  findByIdAndUpdate: vi.fn(),
  findByIdAndDelete: vi.fn(),
}));

vi.mock('@bike4mind/database/social', () => ({ ModalModel: model }));
vi.mock('./modalImageHandler', () => ({ ModalImageHandler: { processModalImageUrl: vi.fn() } }));
vi.mock('@server/utils/cacheExternalImage', () => ({ cacheExternalImage: vi.fn() }));

import { collectModalChanges, createModal, deleteModal, modalAuditTitle, updateModal } from './modalOperations';

const ID = '64b7f0c2a1b2c3d4e5f60718';
const GONE = '64b7f0c2a1b2c3d4e5f60719';
const ID_B = '64b7f0c2a1b2c3d4e5f6071a';

describe('collectModalChanges', () => {
  beforeEach(() => vi.clearAllMocks());

  it('collects the writes that succeeded inside the callback', async () => {
    model.create.mockResolvedValue({ _id: 'new-1', title: 'Welcome' });
    model.findById.mockImplementation(async (id: string) =>
      id === GONE ? { _id: GONE, title: 'Old' } : { _id: ID, tags: [] }
    );
    model.findByIdAndUpdate.mockResolvedValue({ _id: ID, textMessage: 'Banner' });
    model.findByIdAndDelete.mockResolvedValue({ _id: GONE, title: 'Old' });

    const { changes } = await collectModalChanges(async () => {
      await createModal({ type: 'modal', title: 'Welcome' }, 'actor-1');
      await updateModal(ID, { enabled: true }, 'actor-1');
      await deleteModal(GONE);
    });

    expect(model.find).not.toHaveBeenCalled();
    expect(changes).toEqual([
      { kind: 'created', id: 'new-1', title: 'Welcome' },
      { kind: 'updated', id: ID, title: 'Banner' },
      { kind: 'deleted', id: GONE, title: 'Old' },
    ]);
  });

  it('does not collect a delete that found nothing', async () => {
    model.findById.mockResolvedValue(null);

    const { changes } = await collectModalChanges(() => deleteModal(GONE));

    expect(changes).toEqual([]);
  });

  it('hands collected changes to onThrow before rethrowing', async () => {
    model.findById.mockResolvedValue({ _id: GONE, title: 'Old' });
    model.findByIdAndDelete.mockResolvedValue({ _id: GONE, title: 'Old' });
    const onThrow = vi.fn().mockResolvedValue(undefined);

    await expect(
      collectModalChanges(async () => {
        await deleteModal(GONE);
        throw new Error('boom');
      }, onThrow)
    ).rejects.toThrow('boom');

    expect(onThrow).toHaveBeenCalledWith([{ kind: 'deleted', id: GONE, title: 'Old' }]);
  });

  it('does not call onThrow when nothing was written', async () => {
    const onThrow = vi.fn();

    await expect(
      collectModalChanges(async () => {
        throw new Error('boom');
      }, onThrow)
    ).rejects.toThrow('boom');

    expect(onThrow).not.toHaveBeenCalled();
  });

  it('is a no-op outside a collector', async () => {
    model.findById.mockResolvedValue({ _id: GONE, title: 'X' });
    model.findByIdAndDelete.mockResolvedValue({ _id: GONE, title: 'X' });
    await expect(deleteModal(GONE)).resolves.toMatchObject({ success: true });
  });
});

describe('modalAuditTitle', () => {
  it('prefers the title and falls back to the body, then Untitled', () => {
    expect(modalAuditTitle({ title: 'Launch', textMessage: 'Body' })).toBe('Launch');
    expect(modalAuditTitle({ title: null, textMessage: 'Banner body' })).toBe('Banner body');
    expect(modalAuditTitle({})).toBe('Untitled');
  });

  it('caps long banner bodies at 80 characters', () => {
    const title = modalAuditTitle({ textMessage: 'x'.repeat(500) });
    expect(title).toHaveLength(80);
    expect(title.endsWith('...')).toBe(true);
  });
});

describe('updateModal search-term regex escaping', () => {
  beforeEach(() => {
    model.find.mockReset().mockResolvedValue([]);
  });

  it('escapes regex metacharacters in the $regex operand instead of passing them raw', async () => {
    await updateModal(undefined, { title: '(a+)+$' }, 'actor-1');

    expect(model.find).toHaveBeenCalledTimes(1);
    const query = model.find.mock.calls[0][0];
    const titleRe = query.$or[0].title as RegExp;
    const textRe = query.$or[1].textMessage as RegExp;

    // The metacharacters are now literal, not operators.
    expect(titleRe.source).toBe('\\(a\\+\\)\\+\\$');
    expect(textRe.source).toBe('\\(a\\+\\)\\+\\$');

    // The escaped form is a literal, so it matches the raw text and nothing else. (No timing
    // assertion: the `.source` check above already fails if escaping is reverted, and a wall-clock
    // bound would only add CI flake.)
    expect(titleRe.test('(a+)+$')).toBe(true);
    expect(titleRe.test('aaaa')).toBe(false);
  });

  it('coerces a non-string search term instead of throwing inside escapeRegex', async () => {
    // `params` is untyped model output and can carry a number or boolean here. `new RegExp(123)`
    // used to coerce silently; escapeRegex would throw on `.replace`.
    await updateModal(undefined, { title: 123 }, 'actor-1');

    expect(model.find).toHaveBeenCalledTimes(1);
    expect((model.find.mock.calls[0][0].$or[0].title as RegExp).source).toBe('123');
  });

  it('leaves an ordinary search term matchable (contains semantics preserved)', async () => {
    await updateModal(undefined, { title: 'Launch' }, 'actor-1');

    const titleRe = model.find.mock.calls[0][0].$or[0].title as RegExp;
    expect(titleRe.test('Summer Launch Event')).toBe(true);
    expect(titleRe.flags).toContain('i');
  });

  it('fetches only the first match', async () => {
    await updateModal(undefined, { title: 'Launch' }, 'actor-1');

    expect(model.find.mock.calls[0][2]).toEqual({ limit: 1 });
  });
});

describe('updateModal image handling', () => {
  beforeEach(() => vi.clearAllMocks());

  it('does not re-process an unchanged image and passes the actor for a new one', async () => {
    const { ModalImageHandler } = await import('./modalImageHandler');
    const process = vi.mocked(ModalImageHandler.processModalImageUrl);
    process.mockResolvedValue('modal-images/new.png');
    const stored = 'https://b.s3.amazonaws.com/uploads/old.png';
    model.findById.mockResolvedValue({ _id: ID, tags: [], imageUrl: stored });
    model.findByIdAndUpdate.mockResolvedValue({ _id: ID, title: 'T' });

    await updateModal(ID, { imageUrl: stored, enabled: true }, 'actor-1');
    expect(process).not.toHaveBeenCalled();

    await updateModal(ID, { imageUrl: 'https://b.s3.amazonaws.com/uploads/new.png' }, 'actor-1');
    expect(process).toHaveBeenCalledWith('https://b.s3.amazonaws.com/uploads/new.png', 'actor-1');
  });
});

describe('deleteModal title resolution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    model.find.mockReset();
    model.findById.mockReset();
    model.findByIdAndDelete.mockReset();
  });

  it('resolves a title to its single match and deletes by id', async () => {
    const doc = { _id: ID, textMessage: 'Some banner title' };
    model.find.mockResolvedValue([doc]);
    model.findByIdAndDelete.mockResolvedValue(doc);

    await expect(deleteModal('Some banner title')).resolves.toMatchObject({ success: true });

    expect(model.findByIdAndDelete).toHaveBeenCalledTimes(1);
    expect(model.findByIdAndDelete).toHaveBeenCalledWith(ID);
    expect(model.findById).not.toHaveBeenCalled();
  });

  it('resolves a title-only call', async () => {
    const doc = { _id: ID, title: 'Launch' };
    model.find.mockResolvedValue([doc]);
    model.findByIdAndDelete.mockResolvedValue(doc);

    await expect(deleteModal(undefined, { title: 'Launch' })).resolves.toMatchObject({ success: true });

    expect((model.find.mock.calls[0][0].$or[0].title as RegExp).source).toBe('Launch');
  });

  it('deletes nothing and lists candidates when the term is ambiguous', async () => {
    model.find.mockResolvedValue([
      { _id: ID, title: 'Launch v1' },
      { _id: ID_B, title: 'Launch v2' },
    ]);

    const result = await deleteModal(undefined, { title: 'Launch' });

    expect(result).toMatchObject({ success: false });
    expect((result as { error: string }).error).toContain('Multiple modals match "Launch"');
    expect((result as { data: { candidates: unknown[] } }).data.candidates).toEqual([
      { id: ID, title: 'Launch v1' },
      { id: ID_B, title: 'Launch v2' },
    ]);
    expect(model.findByIdAndDelete).not.toHaveBeenCalled();
  });

  it('deletes only the exact match (case-insensitive) when several modals match', async () => {
    const exact = { _id: ID, title: 'Launch' };
    model.find.mockResolvedValue([exact, { _id: ID_B, title: 'Launch v2' }]);
    model.findByIdAndDelete.mockResolvedValue(exact);

    await expect(deleteModal(undefined, { title: 'launch' })).resolves.toMatchObject({ success: true });

    expect(model.findByIdAndDelete).toHaveBeenCalledTimes(1);
    expect(model.findByIdAndDelete).toHaveBeenCalledWith(ID);
  });

  it('deletes nothing when several modals match the term exactly', async () => {
    model.find.mockResolvedValue([
      { _id: ID, title: 'Launch' },
      { _id: ID_B, title: 'launch' },
    ]);

    const result = await deleteModal(undefined, { title: 'Launch' });

    expect(result).toMatchObject({ success: false });
    expect((result as { data: { candidates: unknown[] } }).data.candidates).toHaveLength(2);
    expect(model.findByIdAndDelete).not.toHaveBeenCalled();
  });

  it('deletes nothing when more modals match than the candidate cap', async () => {
    const docs = Array.from({ length: 11 }, (_, i) => ({ _id: `id-${i}`, title: i === 0 ? 'Launch' : `Launch ${i}` }));
    model.find.mockResolvedValue(docs);

    const result = await deleteModal(undefined, { title: 'Launch' });

    expect(model.find.mock.calls[0][2]).toEqual({ limit: 11 });
    expect(result).toMatchObject({ success: false });
    expect((result as { data: { candidates: unknown[] } }).data.candidates).toHaveLength(10);
    expect(model.findByIdAndDelete).not.toHaveBeenCalled();
  });

  it('deletes nothing when the only match is not an exact one', async () => {
    model.find.mockResolvedValue([{ _id: ID, title: 'Launch v1' }]);

    const result = await deleteModal(undefined, { title: 'Launch' });

    expect(result).toMatchObject({ success: false });
    expect((result as { error: string }).error).toContain('No modal matches "Launch" exactly');
    expect((result as { data: { candidates: unknown[] } }).data.candidates).toEqual([{ id: ID, title: 'Launch v1' }]);
    expect(model.findByIdAndDelete).not.toHaveBeenCalled();
  });

  it('reports not found when nothing matches the title', async () => {
    model.find.mockResolvedValue([]);

    await expect(deleteModal(undefined, { title: 'Launch' })).resolves.toEqual({
      success: false,
      error: 'Modal not found',
    });
    expect(model.findByIdAndDelete).not.toHaveBeenCalled();
  });

  it('requires an id or a title', async () => {
    await expect(deleteModal(undefined, {})).resolves.toEqual({
      success: false,
      error: 'Modal ID required for deletion',
    });
    expect(model.find).not.toHaveBeenCalled();
  });

  it('reports not found for an unknown hex id without deleting', async () => {
    model.findById.mockResolvedValue(null);

    await expect(deleteModal(ID)).resolves.toEqual({ success: false, error: 'Modal not found' });
    expect(model.findByIdAndDelete).not.toHaveBeenCalled();
  });
});
