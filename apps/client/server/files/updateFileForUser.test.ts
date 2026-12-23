import type { Request } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  txnOpen: false,
  txnSession: { id: 'txn' },
  deleteObject: vi.fn(),
  updateFabFile: vi.fn(),
  markStale: vi.fn(),
  queueRebuild: vi.fn(),
}));

vi.mock('@bike4mind/database', () => ({
  dataLakeRepository: {},
  dataLakeAccessGrantRepository: {},
  fabFileRepository: {},
  scopedSettingsRepository: {},
  userRepository: {},
  organizationRepository: {},
  withTransaction: async (fn: (session: unknown) => unknown) => {
    h.txnOpen = true;
    try {
      return await fn(h.txnSession);
    } finally {
      h.txnOpen = false;
    }
  },
}));
vi.mock('@bike4mind/services', () => ({ fabFilesService: { updateFabFile: h.updateFabFile } }));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEventSafe: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getFilesStorage: () => ({ delete: h.deleteObject }),
}));
vi.mock('@bike4mind/server-utils/dataLakes/lakeConfigAuditDb', () => ({ lakeConfigAuditDb: {} }));
vi.mock('@bike4mind/server-utils/dataLakes/lakeMembershipAuditDb', () => ({ lakeMembershipAuditDb: {} }));
vi.mock('@bike4mind/server-utils/dataLakes/dataLakeScopes', () => ({ assertDataLakeWriteScope: vi.fn() }));
vi.mock('@server/dataLakes/lakeConfigAuditPrincipal', () => ({ lakeConfigAuditPrincipal: vi.fn() }));
vi.mock('@server/files/rebuildPassagesAfterRewrite', () => ({
  markPassagesStale: h.markStale,
  queuePassageRebuild: h.queueRebuild,
}));

import { updateFileForUser } from './updateFileForUser';

const req = { user: { id: 'editor' }, logger: { error: vi.fn() } } as unknown as Request;
const save = (params: { fileContent?: string }) => updateFileForUser(req, undefined, { id: 'f1', ...params });

describe('updateFileForUser passage rebuild', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.updateFabFile.mockResolvedValue({ id: 'f1', userId: 'owner', mimeType: 'text/plain' });
    h.markStale.mockResolvedValue(true);
  });

  it('marks stale inside the transaction, then queues as the file owner once it closes', async () => {
    const steps: [string, boolean][] = [];
    h.markStale.mockImplementation(async () => {
      steps.push(['mark', h.txnOpen]);
      return true;
    });
    h.queueRebuild.mockImplementation(async () => {
      steps.push(['queue', h.txnOpen]);
    });

    await save({ fileContent: '' });

    expect(steps).toEqual([
      ['mark', true],
      ['queue', false],
    ]);
    expect(h.markStale).toHaveBeenCalledExactlyOnceWith('f1');
    expect(h.queueRebuild).toHaveBeenCalledExactlyOnceWith({ id: 'f1', userId: 'owner' }, req.logger);
  });

  it('hands the service its transaction session and a delete on the files bucket', async () => {
    await save({ fileContent: 'x' });

    const adapters = h.updateFabFile.mock.calls[0][2];
    expect(adapters.session).toBe(h.txnSession);
    await adapters.storage.delete('old/key');
    expect(h.deleteObject).toHaveBeenCalledExactlyOnceWith('old/key');
  });

  it('fails the save when the passages cannot be marked stale', async () => {
    h.markStale.mockRejectedValue(new Error('db down'));

    await expect(save({ fileContent: 'x' })).rejects.toThrow('db down');
    expect(h.queueRebuild).not.toHaveBeenCalled();
  });

  it('queues nothing for a file without passages', async () => {
    h.markStale.mockResolvedValue(false);

    await save({ fileContent: 'x' });

    expect(h.queueRebuild).not.toHaveBeenCalled();
  });

  it('does nothing for a save without content', async () => {
    await save({});

    expect(h.markStale).not.toHaveBeenCalled();
    expect(h.queueRebuild).not.toHaveBeenCalled();
  });

  // PUT /api/files/{id} passes `mimeType: undefined` when the body omits it, and the service returns it.
  it('handles a saved row whose mimeType came back undefined', async () => {
    h.updateFabFile.mockResolvedValue({ id: 'f1', userId: 'owner', mimeType: undefined });

    await save({ fileContent: 'x' });

    expect(h.queueRebuild).toHaveBeenCalledOnce();
  });

  it('does nothing when the save fails', async () => {
    h.updateFabFile.mockRejectedValue(new Error('denied'));

    await expect(save({ fileContent: 'x' })).rejects.toThrow('denied');
    expect(h.markStale).not.toHaveBeenCalled();
    expect(h.queueRebuild).not.toHaveBeenCalled();
  });
});
