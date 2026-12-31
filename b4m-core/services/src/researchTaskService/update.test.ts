import { describe, it, expect, beforeEach, Mock, vi } from 'vitest';
import { update } from './update';
import { IResearchTask, ResearchTaskExecutionType, ResearchTaskType } from '@bike4mind/common';
import { IUserDocument } from '@bike4mind/common';
import { NotFoundError } from '@bike4mind/common';
import { mockResearchTask } from '../__tests__/utils/testUtils';

describe('researchTaskService - update', () => {
  const mockUser = {
    id: 'test-user-123',
    email: 'test@example.com',
    name: 'Test User',
    username: 'testuser',
    createdAt: new Date(),
    updatedAt: new Date(),
  } as IUserDocument;

  let mockResearchTaskRepo: any;
  let adapters: any;

  beforeEach(() => {
    mockResearchTaskRepo = {
      findByIdAndUserId: vi.fn(),
      update: vi.fn(),
    };
    adapters = {
      db: {
        researchTasks: mockResearchTaskRepo,
      },
    };
  });

  it('should update a research task', async () => {
    // Arrange
    const taskId = 'test-task-id';
    const existingTask: IResearchTask = mockResearchTask({
      id: taskId,
      title: 'Original Title',
      description: 'Original Description',
    });

    const updateParams = {
      id: taskId,
      title: 'Updated Title',
      description: 'Updated Description',
      type: ResearchTaskType.SCRAPE,
      urls: ['https://updated.com'],
      canDiscoverLinks: true,
    };

    (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValueOnce(existingTask);
    (mockResearchTaskRepo.update as Mock).mockResolvedValueOnce({
      ...existingTask,
      ...updateParams,
    });

    // Act
    const result = await update(mockUser, updateParams, adapters);

    // Assert
    expect(result).toEqual({
      ...existingTask,
      ...updateParams,
    });
    expect(mockResearchTaskRepo.findByIdAndUserId).toHaveBeenCalledWith(taskId, mockUser.id);
  });

  it('should update a SCRAPE-type research task with url and canDiscoverLinks', async () => {
    // Arrange
    const taskId = 'scrape-task-id';
    const existingTask: IResearchTask = mockResearchTask({
      id: taskId,
      title: 'Original Title',
      description: 'Original Description',
      type: ResearchTaskType.SCRAPE,
      urls: ['https://original.com'],
      canDiscoverLinks: false,
    });

    const updateParams = {
      id: taskId,
      title: 'Updated Title',
      description: 'Updated Description',
      type: ResearchTaskType.SCRAPE,
      urls: ['https://updated.com'],
      canDiscoverLinks: true,
    };

    (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValueOnce(existingTask);
    (mockResearchTaskRepo.update as Mock).mockResolvedValueOnce({
      ...existingTask,
      ...updateParams,
    });

    // Act
    const result = await update(mockUser, updateParams, adapters);

    // Assert
    expect(result).toEqual({
      ...existingTask,
      ...updateParams,
    });
    expect(mockResearchTaskRepo.findByIdAndUserId).toHaveBeenCalledWith(taskId, mockUser.id);
    expect(mockResearchTaskRepo.update).toHaveBeenCalledWith(
      {
        id: taskId,
        title: 'Updated Title',
        description: 'Updated Description',
        urls: ['https://updated.com'],
        canDiscoverLinks: true,
      },
      undefined
    );
  });

  it('stores the accounts of the person editing a scheduled task, and leaves an on-demand one alone', async () => {
    const params = {
      id: 't1',
      title: 'T',
      description: 'D',
      type: ResearchTaskType.SCRAPE,
      urls: ['https://a.com'],
      canDiscoverLinks: false,
    };
    const resolveAccounts = vi.fn(async () => ({ payerOrganizationId: null, workingOrganizationId: null }));
    const task = (executionType: ResearchTaskExecutionType) => mockResearchTask({ id: 't1', executionType });

    mockResearchTaskRepo.findByIdAndUserId.mockResolvedValueOnce(task(ResearchTaskExecutionType.ON_DEMAND));
    await update(mockUser, params, adapters, resolveAccounts);
    expect(resolveAccounts).not.toHaveBeenCalled();
    expect(mockResearchTaskRepo.update.mock.lastCall[0]).not.toHaveProperty('payerOrganizationId');

    mockResearchTaskRepo.findByIdAndUserId.mockResolvedValueOnce(task(ResearchTaskExecutionType.SCHEDULED));
    await update(mockUser, params, adapters, resolveAccounts);
    expect(mockResearchTaskRepo.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ payerOrganizationId: null }),
      {
        unset: ['organizationId'],
      }
    );
  });

  it('should throw NotFoundError when research task is not found', async () => {
    // Arrange
    const taskId = 'non-existent-task';
    const updateParams = {
      id: taskId,
      title: 'Updated Title',
      description: 'Updated Description',
      type: ResearchTaskType.SCRAPE,
      urls: ['https://updated.com'],
      canDiscoverLinks: true,
    };

    (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValueOnce(null);

    // Act & Assert
    const result = update(mockUser, updateParams, adapters);
    await expect(result).rejects.toBeInstanceOf(NotFoundError);
    await expect(result).rejects.toThrow('Research task not found');
    expect(mockResearchTaskRepo.update).not.toHaveBeenCalled();
  });

  it('should handle multiple URLs for SCRAPE-type research task', async () => {
    // Arrange
    const taskId = 'multi-url-task-id';
    const existingTask: IResearchTask = mockResearchTask({
      id: taskId,
      title: 'Original Title',
      description: 'Original Description',
      type: ResearchTaskType.SCRAPE,
      urls: ['https://original.com'],
      canDiscoverLinks: false,
    });

    const updateParams = {
      id: taskId,
      title: 'Updated Title',
      description: 'Updated Description',
      type: ResearchTaskType.SCRAPE,
      urls: ['https://updated.com', 'https://another.com', 'https://third.com'],
      canDiscoverLinks: true,
    };

    (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValueOnce(existingTask);
    (mockResearchTaskRepo.update as Mock).mockResolvedValueOnce({
      ...existingTask,
      ...updateParams,
    });

    // Act
    const result = await update(mockUser, updateParams, adapters);

    // Assert
    expect(result).toEqual({
      ...existingTask,
      ...updateParams,
    });
    expect(result.type).toBe(ResearchTaskType.SCRAPE);
    if (result.type === ResearchTaskType.SCRAPE) {
      expect(result.urls).toHaveLength(3);
      expect(result.urls).toContain('https://updated.com');
      expect(result.urls).toContain('https://another.com');
      expect(result.urls).toContain('https://third.com');
    }
  });

  it('should throw validation error for invalid parameters', async () => {
    // Arrange
    const invalidParams = {
      id: '', // Invalid: empty string
      title: '', // Invalid: empty string
      description: '', // Invalid: empty string
      type: ResearchTaskType.SCRAPE,
      urls: ['https://updated.com'],
      canDiscoverLinks: true,
    };

    // Act & Assert
    await expect(update(mockUser, invalidParams, adapters)).rejects.toThrow();
    expect(mockResearchTaskRepo.update).not.toHaveBeenCalled();
  });

  const deepResearchBody = { id: 't1', title: 'T', description: 'd', type: ResearchTaskType.DEEP_RESEARCH };

  it('answers a task under another agent like a missing one and writes nothing', async () => {
    mockResearchTaskRepo.findByIdAndUserId.mockResolvedValueOnce(mockResearchTask({ id: 't1' }));

    await expect(update(mockUser, { ...deepResearchBody, researchAgentId: 'other-agent' }, adapters)).rejects.toThrow(
      NotFoundError
    );
    expect(mockResearchTaskRepo.update).not.toHaveBeenCalled();
  });

  it('updates the task when the agent id matches', async () => {
    const task = mockResearchTask({ id: 't1', type: ResearchTaskType.DEEP_RESEARCH });
    mockResearchTaskRepo.findByIdAndUserId.mockResolvedValueOnce(task);

    await update(mockUser, { ...deepResearchBody, researchAgentId: task.researchAgentId }, adapters);

    expect(mockResearchTaskRepo.update).toHaveBeenCalledOnce();
  });
});
