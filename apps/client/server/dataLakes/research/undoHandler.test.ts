import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AccessContext } from '@bike4mind/common';
import type { Request } from 'express';

const {
  assertLakeResearchManage,
  undoLakeConfigChange,
  touchIfStable,
  addFileToDataLake,
  removeFileFromDataLake,
  research,
  findConfig,
  assertModel,
} = vi.hoisted(() => ({
  assertLakeResearchManage: vi.fn(),
  undoLakeConfigChange: vi.fn(),
  touchIfStable: vi.fn(),
  addFileToDataLake: vi.fn(),
  removeFileFromDataLake: vi.fn(),
  research: {
    updateResearchConfig: vi.fn(),
    createResearchConfig: vi.fn(),
    setResearchSchedulePaused: vi.fn(),
    deleteResearchConfig: vi.fn(),
  },
  findConfig: vi.fn(),
  assertModel: vi.fn(),
}));

vi.mock('@server/dataLakes/assertLakeResearchManage', () => ({ assertLakeResearchManage }));
vi.mock('@bike4mind/llm-adapters', () => ({ buildApiKeyTable: () => ({}), getAvailableModels: async () => [] }));
vi.mock('@bike4mind/auth/apiKeyService', () => ({ getEffectiveLLMApiKeys: async () => ({}) }));
vi.mock('@bike4mind/database/models/auth/ApiKeyModel', () => ({ apiKeyRepository: {} }));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/server-utils/billing/modelAdmission', () => ({
  createModelAdmission: async () => ({ assert: assertModel }),
}));
vi.mock('@bike4mind/server-utils/billing/reserveRequestCredits', () => ({ resolveRequestBillingOrgId: () => null }));
vi.mock('@bike4mind/server-utils/dataLakes/lakeConfigAuditDb', () => ({ lakeConfigAuditDb: {} }));
vi.mock('@bike4mind/server-utils/dataLakes/lakeMembershipAuditDb', () => ({ lakeMembershipAuditDb: {} }));
vi.mock('@bike4mind/server-utils/files/storageOwnerTransferDb', () => ({ storageOwnerTransferDb: {} }));
vi.mock('@bike4mind/services', () => ({
  dataLakeResearchService: research,
  dataLakeService: { isPlatformLake: () => false, undoLakeConfigChange, addFileToDataLake, removeFileFromDataLake },
}));
vi.mock('@bike4mind/database', () => ({
  withTransaction: (fn: () => Promise<unknown>) => fn(),
  dataLakeProposalRepository: {},
  dataLakeResearchConfigRepository: { findByIdInLake: findConfig },
  dataLakeRepository: { touchIfStable },
  dataLakeAccessGrantRepository: {},
  fabFileRepository: {},
  userRepository: {},
  organizationRepository: {},
  lakeConfigChangeEventRepository: {},
  lakeConfigSnapshotRepository: {},
  lakeConfigUndoClaimRepository: {},
  lakeMembershipChangeEventRepository: {},
  lakeMembershipRemovalRepository: {},
  scopedSettingsRepository: {},
}));

import { undoLakeConfigChangeHandler } from './undoHandler';
import { MCP_KEY_LAKE_JOIN_REFUSED } from '@server/dataLakes/mcpKeyLakeJoin';

const req = { logger: {} } as unknown as Request;
const ctx = {} as AccessContext;

describe('undoLakeConfigChangeHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('checks the manage gate for the lake, then runs the undo', async () => {
    assertLakeResearchManage.mockResolvedValue({ lake: { id: 'lake-1' }, actor: {}, grants: [] });
    undoLakeConfigChange.mockResolvedValue({ entry: null, notes: [] });

    await undoLakeConfigChangeHandler(req, 'lake-1', 'evt-1', ctx);

    expect(assertLakeResearchManage).toHaveBeenCalledWith(req, 'lake-1', ctx);
    expect(undoLakeConfigChange).toHaveBeenCalledWith('evt-1', { id: 'lake-1' }, expect.anything());
    expect(touchIfStable).toHaveBeenCalledWith('lake-1');
  });

  it('stops before the service when the manage gate rejects', async () => {
    assertLakeResearchManage.mockRejectedValue(new Error('forbidden'));

    await expect(undoLakeConfigChangeHandler(req, 'lake-1', 'evt-1', ctx)).rejects.toThrow('forbidden');
    expect(undoLakeConfigChange).not.toHaveBeenCalled();
    expect(touchIfStable).not.toHaveBeenCalled();
  });

  describe('undoing a file removal', () => {
    type UndoActions = { actions: Record<string, (id: string, audit: unknown) => Promise<unknown>> };
    const mcpReq = { logger: {}, apiKeyInfo: { keyId: 'k', exposureCeiling: 'private' } } as unknown as Request;

    beforeEach(() => {
      assertLakeResearchManage.mockResolvedValue({ lake: { id: 'lake-1' }, actor: {}, grants: [] });
    });

    it('refuses an MCP key re-adding the file, and leaves its other undo actions alone', async () => {
      undoLakeConfigChange.mockImplementation(async (_e: string, _l: unknown, deps: UndoActions) => {
        await deps.actions.removeFile('f1', {});
        return deps.actions.addFile('f1', {});
      });

      await expect(undoLakeConfigChangeHandler(mcpReq, 'lake-1', 'evt-1', ctx)).rejects.toMatchObject({
        statusCode: 403,
        message: MCP_KEY_LAKE_JOIN_REFUSED,
      });
      expect(removeFileFromDataLake).toHaveBeenCalledTimes(1);
      expect(addFileToDataLake).not.toHaveBeenCalled();
    });

    it('re-adds the file for a session', async () => {
      undoLakeConfigChange.mockImplementation(async (_e: string, _l: unknown, deps: UndoActions) =>
        deps.actions.addFile('f1', {})
      );

      await undoLakeConfigChangeHandler(req, 'lake-1', 'evt-1', ctx);
      expect(addFileToDataLake).toHaveBeenCalledWith({}, 'lake-1', 'f1', expect.anything(), {});
    });
  });

  describe('undoing a research config change', () => {
    type ConfigActions = {
      actions: {
        updateResearchConfig: (id: string, input: Record<string, unknown>, audit: unknown) => Promise<unknown>;
        setSchedulePaused: (id: string, paused: boolean, audit: unknown) => Promise<unknown>;
        createResearchConfig: (input: Record<string, unknown>, audit: unknown) => Promise<unknown>;
        deleteResearchConfig: (id: string, audit: unknown) => Promise<unknown>;
      };
    };
    const mcpReq = { logger: {}, apiKeyInfo: { keyId: 'k', exposureCeiling: 'private' } } as unknown as Request;
    const plainKeyReq = { logger: {}, apiKeyInfo: { keyId: 'k' } } as unknown as Request;
    // What the service hands the actions for each event, as undoLakeConfigChange.ts builds it.
    const undoTurnOff = (deps: ConfigActions) =>
      deps.actions.updateResearchConfig('c1', { autoAdmitTrusted: true }, {});
    const undoDelete = (deps: ConfigActions) =>
      deps.actions.createResearchConfig(
        { name: 'n', query: 'q', autoAdmitTrusted: true, trustedDomains: ['a.com'] },
        {}
      );
    const undoWidening = (deps: ConfigActions) => deps.actions.updateResearchConfig('c1', { blockedDomains: [] }, {});
    const undoPause = (deps: ConfigActions) => deps.actions.setSchedulePaused('c1', false, {});

    beforeEach(() => {
      assertLakeResearchManage.mockResolvedValue({ lake: { id: 'lake-1' }, actor: {}, grants: [] });
    });

    it.each([
      ['auto-admit back on', undoTurnOff, { autoAdmitTrusted: false }],
      ['a deleted auto-admitting config back', undoDelete, null],
      ['a blocked site off an auto-admitting config', undoWidening, { autoAdmitTrusted: true }],
      ['the schedule of an auto-admitting config back on', undoPause, { autoAdmitTrusted: true }],
    ])('refuses an MCP key putting %s, with nothing written', async (_label, perform, stored) => {
      findConfig.mockResolvedValue(stored);
      undoLakeConfigChange.mockImplementation(async (_e: string, _l: unknown, deps: ConfigActions) => perform(deps));

      await expect(undoLakeConfigChangeHandler(mcpReq, 'lake-1', 'evt-1', ctx)).rejects.toMatchObject({
        statusCode: 403,
        message: MCP_KEY_LAKE_JOIN_REFUSED,
      });
      expect(research.updateResearchConfig).not.toHaveBeenCalled();
      expect(research.createResearchConfig).not.toHaveBeenCalled();
      expect(research.setResearchSchedulePaused).not.toHaveBeenCalled();
      expect(touchIfStable).not.toHaveBeenCalled();
    });

    it.each([
      ['a session', req],
      ['a plain key', plainKeyReq],
    ])('lets %s undo both', async (_label, caller) => {
      findConfig.mockResolvedValue({ autoAdmitTrusted: false });
      undoLakeConfigChange.mockImplementation(async (_e: string, _l: unknown, deps: ConfigActions) => {
        await undoTurnOff(deps);
        return undoDelete(deps);
      });

      await undoLakeConfigChangeHandler(caller, 'lake-1', 'evt-1', ctx);
      expect(research.updateResearchConfig).toHaveBeenCalledWith(
        'c1',
        { id: 'lake-1' },
        {},
        [],
        { autoAdmitTrusted: true },
        expect.anything()
      );
      expect(research.createResearchConfig).toHaveBeenCalledWith(
        { id: 'lake-1' },
        {},
        [],
        expect.objectContaining({ autoAdmitTrusted: true }),
        expect.anything()
      );
    });

    it('refuses a key restoring a judge model it may not use', async () => {
      assertModel.mockRejectedValue(new Error('model refused'));
      const restore = (perform: (deps: ConfigActions) => Promise<unknown>) => {
        undoLakeConfigChange.mockImplementationOnce(async (_e: string, _l: unknown, deps: ConfigActions) =>
          perform(deps)
        );
        return undoLakeConfigChangeHandler(plainKeyReq, 'lake-1', 'evt-1', ctx);
      };
      const model = 'claude-fable-5-2';

      await expect(restore(d => d.actions.updateResearchConfig('c1', { model }, {}))).rejects.toThrow('model refused');
      await expect(restore(d => d.actions.createResearchConfig({ model }, {}))).rejects.toThrow('model refused');
      expect(research.updateResearchConfig).not.toHaveBeenCalled();
      expect(research.createResearchConfig).not.toHaveBeenCalled();
    });

    it('lets an MCP key undo a change on a config that does not auto-admit', async () => {
      findConfig.mockResolvedValue({ autoAdmitTrusted: false });
      undoLakeConfigChange.mockImplementation(async (_e: string, _l: unknown, deps: ConfigActions) =>
        undoWidening(deps)
      );

      await undoLakeConfigChangeHandler(mcpReq, 'lake-1', 'evt-1', ctx);
      expect(findConfig).toHaveBeenCalledWith('c1', 'lake-1');
      expect(research.updateResearchConfig).toHaveBeenCalledWith(
        'c1',
        { id: 'lake-1' },
        {},
        [],
        { blockedDomains: [] },
        expect.anything()
      );
    });

    it.each([
      ['a resume (pause)', (deps: ConfigActions) => deps.actions.setSchedulePaused('c1', true, {})],
      [
        'a turn-on (turn-off)',
        (deps: ConfigActions) => deps.actions.updateResearchConfig('c1', { autoAdmitTrusted: false }, {}),
      ],
      ['a rename', (deps: ConfigActions) => deps.actions.updateResearchConfig('c1', { name: 'old' }, {})],
    ])('lets an MCP key undo %s on an auto-admitting config', async (_label, perform) => {
      findConfig.mockResolvedValue({ autoAdmitTrusted: true });
      undoLakeConfigChange.mockImplementation(async (_e: string, _l: unknown, deps: ConfigActions) => perform(deps));

      await undoLakeConfigChangeHandler(mcpReq, 'lake-1', 'evt-1', ctx);
      expect(findConfig).toHaveBeenCalledWith('c1', 'lake-1');
      expect(touchIfStable).toHaveBeenCalledWith('lake-1');
    });

    it('lets an MCP key undo the creation of an auto-admitting config, which removes it', async () => {
      findConfig.mockResolvedValue({ autoAdmitTrusted: true });
      undoLakeConfigChange.mockImplementation(async (_e: string, _l: unknown, deps: ConfigActions) =>
        deps.actions.deleteResearchConfig('c1', {})
      );

      await undoLakeConfigChangeHandler(mcpReq, 'lake-1', 'evt-1', ctx);
      expect(research.deleteResearchConfig).toHaveBeenCalledWith('c1', { id: 'lake-1' }, {}, [], expect.anything());
    });

    it('forwards the exact undo to the service on an auto-admitting config', async () => {
      findConfig.mockResolvedValue({ autoAdmitTrusted: true });
      undoLakeConfigChange.mockImplementation(async (_e: string, _l: unknown, deps: ConfigActions) => {
        await deps.actions.setSchedulePaused('c1', true, {});
        await deps.actions.updateResearchConfig('c1', { autoAdmitTrusted: false }, {});
        return deps.actions.updateResearchConfig('c1', { name: 'old' }, {});
      });

      await undoLakeConfigChangeHandler(mcpReq, 'lake-1', 'evt-1', ctx);
      expect(research.setResearchSchedulePaused).toHaveBeenCalledWith(
        'c1',
        { id: 'lake-1' },
        true,
        {},
        [],
        expect.anything()
      );
      expect(research.updateResearchConfig).toHaveBeenNthCalledWith(
        1,
        'c1',
        { id: 'lake-1' },
        {},
        [],
        { autoAdmitTrusted: false },
        expect.anything()
      );
      expect(research.updateResearchConfig).toHaveBeenNthCalledWith(
        2,
        'c1',
        { id: 'lake-1' },
        {},
        [],
        { name: 'old' },
        expect.anything()
      );
    });
  });
});
