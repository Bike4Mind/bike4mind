import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  pauseDepartedMemberSchedules,
  type PauseDepartedMemberSchedulesAdapters,
} from './pauseDepartedMemberSchedules';

const users = { findById: vi.fn() };
const dataLakes = { findIdsCreatedBy: vi.fn() };
const dataLakeResearchConfigs = { pauseForDepartedOwner: vi.fn() };
const sessionAgentConfigs = { pauseForDepartedOwner: vi.fn() };
const researchTasks = { recordDepartedPayer: vi.fn() };
const deepAgentCharters = { recordDepartedPayer: vi.fn() };
const record = vi.fn();
const adapters = {
  db: {
    users,
    dataLakes,
    dataLakeResearchConfigs,
    researchTasks,
    deepAgentCharters,
    sessionAgentConfigs,
    lakeConfigChangeEvents: { record },
  },
} as unknown as PauseDepartedMemberSchedulesAdapters;

beforeEach(() => {
  vi.clearAllMocks();
  users.findById.mockResolvedValue({ id: 'u1', organizationId: 'org-1' });
  dataLakes.findIdsCreatedBy.mockResolvedValue([
    { id: 'own' },
    { id: 'team', organizationId: 'org-1' },
    { id: 'platform', ownerKind: 'platform' },
  ]);
  dataLakeResearchConfigs.pauseForDepartedOwner.mockResolvedValue([{ id: 'c1', name: 'Weekly', dataLakeId: 'team' }]);
});

describe('pauseDepartedMemberSchedules', () => {
  it('pauses agent messages and the research of every lake the member owns, and records it in lake history', async () => {
    await pauseDepartedMemberSchedules('u1', 'org-1', adapters);

    expect(sessionAgentConfigs.pauseForDepartedOwner).toHaveBeenCalledWith('u1', 'org-1', { includeUnstored: true });
    expect(researchTasks.recordDepartedPayer).toHaveBeenCalledExactlyOnceWith('u1', 'org-1');
    expect(deepAgentCharters.recordDepartedPayer).toHaveBeenCalledExactlyOnceWith('u1', 'org-1');
    expect(dataLakeResearchConfigs.pauseForDepartedOwner).toHaveBeenCalledWith({
      organizationId: 'org-1',
      lakeIds: ['own', 'team'],
      organizationLakeIds: ['team'],
      includeUnstored: true,
    });
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ dataLakeId: 'team' }));
  });

  it('leaves schedules without stored accounts alone when another organization is the saved payer', async () => {
    users.findById.mockResolvedValue({ id: 'u1', organizationId: 'org-2' });
    await pauseDepartedMemberSchedules('u1', 'org-1', adapters);
    expect(sessionAgentConfigs.pauseForDepartedOwner).toHaveBeenCalledWith('u1', 'org-1', { includeUnstored: false });
    expect(researchTasks.recordDepartedPayer).not.toHaveBeenCalled();
    expect(deepAgentCharters.recordDepartedPayer).not.toHaveBeenCalled();
  });
});
