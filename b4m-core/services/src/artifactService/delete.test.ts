import { describe, it, expect, beforeEach, afterEach, vi, Mock } from 'vitest';
import { ForbiddenError, NotFoundError, UnauthorizedError } from '@bike4mind/utils';
import { retireArtifactInstalls } from '../installedAppService/retireArtifactInstalls';
import { deleteArtifact } from './delete';

vi.mock('../installedAppService/retireArtifactInstalls', () => ({ retireArtifactInstalls: vi.fn() }));
const installedApps = { marker: 'installed-app adapters' };

describe('deleteArtifact (narrowed soft-delete write)', () => {
  const NOW = new Date('2026-01-01T00:00:00Z');
  let db: { artifacts: { findOne: Mock; update: Mock } };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    db = { artifacts: { findOne: vi.fn(), update: vi.fn().mockResolvedValue(undefined) } };
    vi.mocked(retireArtifactInstalls).mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('writes only the soft-delete fields for the owner', async () => {
    db.artifacts.findOne.mockResolvedValue({ id: 'art-1', userId: 'owner-1', title: 'T', content: 'C' });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await deleteArtifact('owner-1', { id: 'art-1' }, { db, installedApps } as any);

    expect(db.artifacts.update).toHaveBeenCalledTimes(1);
    expect(db.artifacts.update.mock.calls[0]).toStrictEqual([
      { id: 'art-1', deletedAt: NOW, status: 'deleted', updatedAt: NOW },
    ]);
    expect(retireArtifactInstalls).toHaveBeenCalledExactlyOnceWith(['art-1'], installedApps);
  });

  describe('livePages (delete with unpublish)', () => {
    type Adapters = Parameters<typeof deleteArtifact>[2];
    const withLivePages = (unpublish: Mock) => ({ db, installedApps, livePages: { unpublish } }) as unknown as Adapters;

    it('takes the live pages down before the soft delete', async () => {
      db.artifacts.findOne.mockResolvedValue({ id: 'art-1', userId: 'owner-1' });
      const order: string[] = [];
      const unpublish = vi.fn(async () => order.push('unpublish'));
      db.artifacts.update.mockImplementation(async () => order.push('update'));

      await deleteArtifact('owner-1', { id: 'art-1' }, withLivePages(unpublish));

      expect(unpublish).toHaveBeenCalledExactlyOnceWith('art-1');
      expect(order).toEqual(['unpublish', 'update']);
    });

    it('leaves the artifact in place when taking the pages down fails', async () => {
      db.artifacts.findOne.mockResolvedValue({ id: 'art-1', userId: 'owner-1' });
      const unpublish = vi.fn().mockRejectedValue(new Error('cdn down'));

      await expect(deleteArtifact('owner-1', { id: 'art-1' }, withLivePages(unpublish))).rejects.toThrow('cdn down');
      expect(db.artifacts.update).not.toHaveBeenCalled();
    });

    it('never unpublishes for a caller who may not delete the artifact', async () => {
      db.artifacts.findOne.mockResolvedValue({ id: 'art-1', userId: 'owner-1' });
      const unpublish = vi.fn();

      await expect(deleteArtifact('stranger', { id: 'art-1' }, withLivePages(unpublish))).rejects.toThrow(
        UnauthorizedError
      );
      expect(unpublish).not.toHaveBeenCalled();
    });

    it('refuses unpublish from a delete-permitted caller who does not own the artifact, deleting nothing', async () => {
      db.artifacts.findOne.mockResolvedValue({
        id: 'art-1',
        userId: 'owner-1',
        permissions: { canDelete: ['editor'] },
      });
      const unpublish = vi.fn();

      await expect(deleteArtifact('editor', { id: 'art-1' }, withLivePages(unpublish))).rejects.toThrow(ForbiddenError);
      expect(unpublish).not.toHaveBeenCalled();
      expect(db.artifacts.update).not.toHaveBeenCalled();
    });

    it('does not unpublish an already-deleted artifact', async () => {
      db.artifacts.findOne.mockResolvedValue({ id: 'art-1', userId: 'owner-1', deletedAt: NOW });
      const unpublish = vi.fn();

      await expect(deleteArtifact('owner-1', { id: 'art-1' }, withLivePages(unpublish))).rejects.toThrow(NotFoundError);
      expect(unpublish).not.toHaveBeenCalled();
    });
  });

  it('keeps the delete and throws when retiring installs fails', async () => {
    db.artifacts.findOne.mockResolvedValue({ id: 'art-1', userId: 'owner-1' });
    vi.mocked(retireArtifactInstalls).mockRejectedValueOnce(new Error('storage unavailable'));

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(deleteArtifact('owner-1', { id: 'art-1' }, { db, installedApps } as any)).rejects.toThrow(
      'storage unavailable'
    );
    expect(db.artifacts.update).toHaveBeenCalledTimes(1);
  });

  it('writes the same narrowed partial for a user listed in permissions.canDelete', async () => {
    db.artifacts.findOne.mockResolvedValue({
      id: 'art-2',
      userId: 'owner-1',
      permissions: { canDelete: ['helper-1'] },
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await deleteArtifact('helper-1', { id: 'art-2' }, { db, installedApps } as any);

    expect(db.artifacts.update).toHaveBeenCalledTimes(1);
    expect(db.artifacts.update.mock.calls[0]).toStrictEqual([
      { id: 'art-2', deletedAt: NOW, status: 'deleted', updatedAt: NOW },
    ]);
  });

  it('does not write when the caller lacks delete access', async () => {
    db.artifacts.findOne.mockResolvedValue({ id: 'art-3', userId: 'owner-1' });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(deleteArtifact('stranger', { id: 'art-3' }, { db, installedApps } as any)).rejects.toThrow(
      UnauthorizedError
    );
    expect(db.artifacts.update).not.toHaveBeenCalled();
  });

  it('does not write when the artifact is missing or already deleted', async () => {
    db.artifacts.findOne.mockResolvedValueOnce(null);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(deleteArtifact('owner-1', { id: 'x' }, { db, installedApps } as any)).rejects.toThrow(NotFoundError);

    db.artifacts.findOne.mockResolvedValueOnce({ id: 'y', userId: 'owner-1', deletedAt: NOW });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(deleteArtifact('owner-1', { id: 'y' }, { db, installedApps } as any)).rejects.toThrow(NotFoundError);
    expect(db.artifacts.update).not.toHaveBeenCalled();
    // A repeated delete by someone who may delete it retries the retirement; a missing artifact does not.
    expect(retireArtifactInstalls).toHaveBeenCalledExactlyOnceWith(['y'], installedApps);
  });

  it('does not retry retiring for a caller who may not delete the already-deleted artifact', async () => {
    db.artifacts.findOne.mockResolvedValue({ id: 'y', userId: 'owner-1', deletedAt: NOW });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(deleteArtifact('stranger', { id: 'y' }, { db, installedApps } as any)).rejects.toThrow(NotFoundError);
    expect(retireArtifactInstalls).not.toHaveBeenCalled();
  });
});
