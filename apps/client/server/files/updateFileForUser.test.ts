import type { Request } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  txnOpen: false,
  rebuiltInsideTxn: false,
  updateFabFile: vi.fn(),
  rebuildPassages: vi.fn(),
}));

vi.mock('@bike4mind/database', () => ({
  dataLakeRepository: {},
  dataLakeAccessGrantRepository: {},
  fabFileRepository: {},
  scopedSettingsRepository: {},
  userRepository: {},
  organizationRepository: {},
  withTransaction: async (fn: () => unknown) => {
    h.txnOpen = true;
    try {
      return await fn();
    } finally {
      h.txnOpen = false;
    }
  },
}));
vi.mock('@bike4mind/services', () => ({ fabFilesService: { updateFabFile: h.updateFabFile } }));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEventSafe: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({ getFilesStorage: vi.fn() }));
vi.mock('@bike4mind/server-utils/dataLakes/lakeConfigAuditDb', () => ({ lakeConfigAuditDb: {} }));
vi.mock('@bike4mind/server-utils/dataLakes/lakeMembershipAuditDb', () => ({ lakeMembershipAuditDb: {} }));
vi.mock('@bike4mind/server-utils/dataLakes/dataLakeScopes', () => ({ assertDataLakeWriteScope: vi.fn() }));
vi.mock('@server/dataLakes/lakeConfigAuditPrincipal', () => ({ lakeConfigAuditPrincipal: vi.fn() }));
vi.mock('@server/files/rebuildPassagesAfterRewrite', () => ({ rebuildPassagesAfterRewrite: h.rebuildPassages }));

import { updateFileForUser } from './updateFileForUser';

const req = { user: { id: 'editor' }, logger: { error: vi.fn() } } as unknown as Request;
const save = (params: { fileContent?: string }) => updateFileForUser(req, undefined, { id: 'f1', ...params });

describe('updateFileForUser passage rebuild', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.rebuiltInsideTxn = false;
    h.updateFabFile.mockResolvedValue({ id: 'f1', userId: 'owner', mimeType: 'text/plain' });
    h.rebuildPassages.mockImplementation(async () => {
      h.rebuiltInsideTxn = h.txnOpen;
    });
  });

  it('rebuilds as the file owner, after the transaction closes, even for emptied content', async () => {
    await save({ fileContent: '' });

    expect(h.rebuildPassages).toHaveBeenCalledExactlyOnceWith({ id: 'f1', userId: 'owner' }, req.logger);
    expect(h.rebuiltInsideTxn).toBe(false);
  });

  it('does nothing for a save without content', async () => {
    await save({});

    expect(h.rebuildPassages).not.toHaveBeenCalled();
  });

  it('does nothing for an image, whose content the service ignores', async () => {
    h.updateFabFile.mockResolvedValue({ id: 'f1', userId: 'owner', mimeType: 'image/png' });

    await save({ fileContent: 'x' });

    expect(h.rebuildPassages).not.toHaveBeenCalled();
  });

  it('does nothing when the save fails', async () => {
    h.updateFabFile.mockRejectedValue(new Error('denied'));

    await expect(save({ fileContent: 'x' })).rejects.toThrow('denied');
    expect(h.rebuildPassages).not.toHaveBeenCalled();
  });
});
