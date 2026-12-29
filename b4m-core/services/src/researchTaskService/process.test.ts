import { describe, it, expect, beforeEach, Mock, vi } from 'vitest';
import * as processModule from './process';
const { process } = processModule;

import { IResearchTask, ResearchTaskStatus, KnowledgeType, ResearchTaskType } from '@bike4mind/common';
import { NotFoundError, BadRequestError } from '@bike4mind/utils';
import * as fabFilesService from '../fabFileService';
import * as tagService from '../tagService';
import { mockResearchTask } from '../__tests__/utils/testUtils';
import { findOrUpdateExistingResearchData, createSendStatusUpdate } from './utils';
import { getLinksFromHtml } from '../lib/cheerio';
import { performDeepResearch } from '../llm/tools/implementation/deepResearch';

vi.mock('../lib/turndown', () => ({
  htmlToMarkdown: vi.fn().mockImplementation(html => html),
  listMarkdownLinks: vi.fn(),
}));

vi.mock('../lib/cheerio', () => ({
  getLinksFromHtml: vi.fn().mockReturnValue([]),
}));

vi.mock('../llm/tools/implementation/deepResearch', () => ({ performDeepResearch: vi.fn() }));
vi.mock('../apiKeyService', () => ({ getEffectiveLLMApiKeys: vi.fn(async () => ({ openai: 'sk-platform-test' })) }));

vi.mock('../fabFileService', () => ({ createFabFile: vi.fn() }));
vi.mock('../taskSchedulerService', () => ({ create: vi.fn() }));
vi.mock('../tagService', () => ({ createFileTag: vi.fn() }));

vi.mock('@bike4mind/utils', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/utils')>();
  return {
    ...actual,
    NotFoundError: actual.NotFoundError,
    BadRequestError: actual.BadRequestError,
    FunctionQueueRunner: vi.fn().mockImplementation(function () {
      return {
        add: vi.fn().mockImplementation(async fn => {
          // Execute the function immediately in tests instead of queueing
          return await fn();
        }),
        close: vi.fn().mockResolvedValue(undefined),
      };
    }),
  };
});

vi.mock('axios', () => ({
  default: {
    get: vi.fn(),
  },
}));

vi.mock('file-type', () => ({
  fileTypeFromBuffer: vi.fn(),
}));

vi.mock('./utils', () => ({
  findOrUpdateExistingResearchData: vi.fn(),
  createSendStatusUpdate: vi.fn(),
}));

describe('researchTaskService - process', () => {
  let mockResearchTaskRepo: any;
  let mockFabFileRepo: any;
  let mockUserRepo: any;
  let mockAdminSettingsRepo: any;
  let mockResearchDataRepo: any;
  let mockFileTagRepo: any;
  let mockLLM: any;
  let mockLogger: any;
  let mockStorage: any;
  let adapters: any;
  let mockUser: any;
  let mockSendStatusUpdate: any;

  beforeEach(() => {
    vi.clearAllMocks();
    mockResearchTaskRepo = {
      create: vi.fn(),
      findAllByUserId: vi.fn(),
      find: vi.fn(),
      findOne: vi.fn(),
      findById: vi.fn(),
      findByIdAndUserId: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      count: vi.fn(),
      updateMany: vi.fn(),
      addWarning: vi.fn(),
    };
    mockFabFileRepo = {
      create: vi.fn(),
      findById: vi.fn(),
      update: vi.fn(),
    };
    mockUserRepo = {
      findById: vi.fn(),
    };
    mockAdminSettingsRepo = {
      findOne: vi.fn(),
    };
    mockResearchDataRepo = {
      create: vi.fn().mockImplementation(data => ({
        id: 'mock-research-data-id',
        ...data,
      })),
      findAllByResearchTaskId: vi.fn(),
      findByResearchAgentIdAndResearchTaskId: vi.fn(),
      findById: vi.fn(),
      findByMetadataUrlAndUserId: vi.fn().mockResolvedValue(null),
      findByMetadataUrlAndOrganizationId: vi.fn().mockResolvedValue(null),
      findByUrlAndOrganizationId: vi.fn().mockResolvedValue(null),
      findByUrlAndUserIdAndOrganizationId: vi.fn().mockResolvedValue(null),
      findByUrlAndUserId: vi.fn().mockResolvedValue(null),
      existsByUrlAndResearchTaskId: vi.fn().mockResolvedValue(false),
      update: vi.fn(),
    };
    mockFileTagRepo = {
      findByIdAndUserId: vi.fn(),
      create: vi.fn(),
      findByFoldedNameAndUserId: vi.fn(),
    };
    mockLLM = {
      complete: vi.fn(),
      getModelInfo: vi.fn(),
    };
    mockLogger = {
      info: vi.fn(),
      error: vi.fn(),
    };
    mockStorage = {
      upload: vi.fn(),
      generateSignedUrl: vi.fn(),
    };
    adapters = {
      db: {
        transaction: async <T>(fn: () => Promise<T>) => fn(),
        researchTasks: mockResearchTaskRepo,
        fabFiles: mockFabFileRepo,
        users: mockUserRepo,
        adminSettings: mockAdminSettingsRepo,
        researchDatas: mockResearchDataRepo,
        fileTags: mockFileTagRepo,
      },
      llm: mockLLM,
      scraper: {
        fetch: vi.fn(),
      },
      storage: mockStorage,
      logger: mockLogger,
      jobs: {
        file: {
          chunk: vi.fn(),
        },
        researchTasks: {
          processDiscoveredLinks: vi.fn(),
          sendToClient: vi.fn(),
        },
      },
    };

    mockUser = {
      id: 'test-user-id',
      email: 'test@example.com',
    };

    mockSendStatusUpdate = vi.fn().mockResolvedValue(undefined);

    (createSendStatusUpdate as any).mockReturnValue(mockSendStatusUpdate);

    (findOrUpdateExistingResearchData as any).mockResolvedValue(null);

    (fabFilesService.createFabFile as Mock).mockImplementation(async (userId, data) => ({
      id: 'mock-fab-file-id',
      ...data,
      content: '# Scraped Title\nTest content', // Always use markdown content
      fileSize: Buffer.byteLength('# Scraped Title\nTest content', 'utf8'),
    }));
  });

  it('keeps the metered worker backend for deep research instead of passing replacement provider keys', async () => {
    const task = mockResearchTask({
      id: 'deep-task',
      type: ResearchTaskType.DEEP_RESEARCH,
      description: 'Research bicycles',
    });
    mockResearchTaskRepo.findByIdAndUserId.mockResolvedValue(task);
    mockResearchTaskRepo.findById.mockResolvedValue(task);
    mockLLM.currentModel = 'metered-operations-model';
    vi.mocked(performDeepResearch).mockResolvedValue({
      success: true,
      data: { findings: [], finalAnalysisPrompt: '', completedSteps: 1, totalSteps: 1 },
    });

    await expect(process(mockUser, { id: task.id }, adapters)).resolves.toEqual({ completedDeepResearch: true });

    expect(performDeepResearch).toHaveBeenCalledOnce();
    const [context, , config] = vi.mocked(performDeepResearch).mock.calls[0];
    expect(context.llm).toBe(mockLLM);
    expect(config?.model).toBe('metered-operations-model');
    expect(config).not.toHaveProperty('apiKeys');
  });

  it('hands deep research the caller follow set when EnableLakeFollow is on, and none when it is off', async () => {
    const task = mockResearchTask({ id: 'deep-task', type: ResearchTaskType.DEEP_RESEARCH, description: 'Research' });
    mockResearchTaskRepo.findByIdAndUserId.mockResolvedValue(task);
    mockResearchTaskRepo.findById.mockResolvedValue(task);
    vi.mocked(performDeepResearch).mockResolvedValue({
      success: true,
      data: { findings: [], finalAnalysisPrompt: '', completedSteps: 1, totalSteps: 1 },
    });
    const listLakeIdsForUser = vi.fn().mockResolvedValue(['lake-1']);
    mockAdminSettingsRepo.getSettingsValue = vi.fn(async (name: string) => name === 'EnableLakeFollow');
    adapters.db.lakeFollows = { listLakeIdsForUser };

    await process(mockUser, { id: task.id }, adapters);
    expect(vi.mocked(performDeepResearch).mock.calls[0][0].followedLakeIds).toEqual(['lake-1']);
    expect(listLakeIdsForUser).toHaveBeenCalledWith(mockUser.id);

    vi.mocked(performDeepResearch).mockClear();
    mockAdminSettingsRepo.getSettingsValue = vi.fn().mockResolvedValue(false);
    const rerun = mockResearchTask({ id: 'deep-task', type: ResearchTaskType.DEEP_RESEARCH, description: 'Research' });
    mockResearchTaskRepo.findByIdAndUserId.mockResolvedValue(rerun);
    mockResearchTaskRepo.findById.mockResolvedValue(rerun);
    await process(mockUser, { id: rerun.id }, adapters);
    expect(vi.mocked(performDeepResearch).mock.calls[0][0].followedLakeIds).toBeUndefined();
  });

  it('should process a scrape research task successfully', async () => {
    // Arrange
    const taskId = 'test-task-id';
    const mockTask: IResearchTask = mockResearchTask({
      id: taskId,
      canDiscoverLinks: true,
      urls: ['https://example.com'],
    });

    const mockMarkdownContent = '# Scraped Title\nTest content';
    const mockLinks = [
      { url: 'https://example.com/1', text: 'Link 1', downloadable: false, relevanceScore: 0.9, recommended: true },
      { url: 'https://example.com/2', text: 'Link 2', downloadable: true, relevanceScore: 0.8, recommended: true },
    ];

    const mockFabFile = {
      id: 'mock-fab-file-id',
      fileName: `${mockTask.title} (2/1).md`, // Updated to match new naming pattern
      mimeType: 'text/markdown',
      fileSize: Buffer.byteLength(mockMarkdownContent, 'utf8'),
      type: KnowledgeType.TEXT,
      content: mockMarkdownContent,
    };

    (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValue(mockTask);
    (mockResearchTaskRepo.findById as Mock).mockResolvedValue(mockTask);
    (mockResearchDataRepo.findByResearchAgentIdAndResearchTaskId as Mock).mockResolvedValue(null); // <-- Ensure returns null
    (mockLLM.complete as Mock).mockImplementation(async (_messages, cb) => {
      await cb(JSON.stringify(mockLinks));
    });
    (fabFilesService.createFabFile as Mock).mockResolvedValue(mockFabFile);
    (adapters.scraper.fetch as Mock).mockResolvedValue({ rawHtml: mockMarkdownContent, metadata: {} });
    // Act
    await process(mockUser, { id: taskId }, adapters);

    // Assert
    expect(mockResearchTaskRepo.update.mock.calls[0][0]).toStrictEqual({
      id: taskId,
      status: ResearchTaskStatus.PROCESSING,
      warnings: [],
    });
    expect(mockResearchTaskRepo.findByIdAndUserId).toHaveBeenCalledWith(taskId, mockUser.id);
    // Check that scraper.fetch was called with the first URL from the urls array
    expect(adapters.scraper.fetch).toHaveBeenCalledWith('https://example.com');
    // LLM processing is no longer called in this function
    expect(mockLLM.complete).not.toHaveBeenCalled();

    expect(fabFilesService.createFabFile).toHaveBeenCalledWith(
      mockTask.userId,
      {
        fileName: `${mockTask.title} (2/1).md`,
        mimeType: 'text/markdown',
        fileSize: Buffer.byteLength(mockMarkdownContent, 'utf8'),
        type: KnowledgeType.TEXT,
        content: mockMarkdownContent,
        tags: [],
        organizationId: undefined,
      },
      { db: adapters.db, storage: adapters.storage, dropRefusedPrefixArmJoins: true }
    );

    expect(mockResearchDataRepo.create).toHaveBeenCalledWith({
      fabFileId: mockFabFile.id,
      researchAgentId: mockTask.researchAgentId,
      researchTaskId: mockTask.id,
      organizationId: mockTask.organizationId,
      metaData: { url: 'https://example.com' },
      url: 'https://example.com',
      userId: mockTask.userId,
    });

    // Check that discoveredLinks is set when canDiscoverLinks is true
    expect(mockTask).toHaveProperty('discoveredLinks', []);
    expect(mockResearchTaskRepo.update).toHaveBeenCalledWith({
      id: mockTask.id,
      status: ResearchTaskStatus.COMPLETED,
      statusCompletedAt: expect.any(Date),
    });
  });

  it('persists discovered links before process() re-reads the task', async () => {
    const taskId = 'test-task-id';
    const mockTask: IResearchTask = mockResearchTask({
      id: taskId,
      canDiscoverLinks: true,
      urls: ['https://example.com'],
    });

    (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValue(mockTask);
    (mockResearchTaskRepo.findById as Mock).mockResolvedValue({ ...mockTask, discoveredLinks: [] });
    (adapters.scraper.fetch as Mock).mockResolvedValue({ rawHtml: '<html></html>', metadata: {} });
    (getLinksFromHtml as Mock).mockReturnValueOnce(['https://example.com/a', 'https://example.com/b']);

    await process(mockUser, { id: taskId }, adapters);

    const expectedLinks = [
      { url: 'https://example.com/a', status: 'pending', sourceUrl: 'https://example.com' },
      { url: 'https://example.com/b', status: 'pending', sourceUrl: 'https://example.com' },
    ];
    const updateMock = mockResearchTaskRepo.update as Mock;
    const linksWriteIndex = updateMock.mock.calls.findIndex(
      ([arg]) => Object.keys(arg).sort().join() === 'discoveredLinks,id'
    );
    expect(linksWriteIndex).toBeGreaterThanOrEqual(0);
    expect(updateMock.mock.calls[linksWriteIndex][0]).toEqual({ id: taskId, discoveredLinks: expectedLinks });
    expect(updateMock.mock.invocationCallOrder[linksWriteIndex]).toBeLessThan(
      (mockResearchTaskRepo.findById as Mock).mock.invocationCallOrder[0]
    );
  });

  it('does not re-queue previously discovered links that are no longer on the page', async () => {
    const taskId = 'test-task-id';
    const mockTask: IResearchTask = mockResearchTask({
      id: taskId,
      canDiscoverLinks: true,
      urls: ['https://example.com'],
      discoveredLinks: [
        { url: 'https://example.com/old', status: 'completed', sourceUrl: 'https://example.com' },
        { url: 'https://example.com/a', status: 'completed', sourceUrl: 'https://example.com' },
      ],
    });

    (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValue(mockTask);
    (mockResearchTaskRepo.findById as Mock).mockResolvedValue({ ...mockTask });
    (adapters.scraper.fetch as Mock).mockResolvedValue({ rawHtml: '<html></html>', metadata: {} });
    (getLinksFromHtml as Mock).mockReturnValueOnce(['https://example.com/a']);

    await process(mockUser, { id: taskId }, adapters);

    expect(mockResearchTaskRepo.update).toHaveBeenCalledWith({
      id: taskId,
      discoveredLinks: [
        { url: 'https://example.com/old', status: 'completed', sourceUrl: 'https://example.com' },
        { url: 'https://example.com/a', status: 'pending', sourceUrl: 'https://example.com' },
      ],
    });
  });

  it('should throw NotFoundError when task is not found', async () => {
    // Arrange
    const taskId = 'non-existent-task';
    (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValue(null);

    // Act & Assert
    await expect(process(mockUser, { id: taskId }, adapters)).rejects.toThrow(NotFoundError);
  });

  it('should throw BadRequestError when task is already completed', async () => {
    // Arrange
    const taskId = 'completed-task';
    const mockTask: IResearchTask = mockResearchTask({ id: taskId, status: ResearchTaskStatus.COMPLETED });

    (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValue(mockTask);

    // Act & Assert
    await expect(process(mockUser, { id: taskId }, adapters)).rejects.toThrow(BadRequestError);
  });

  // File chunking test removed - chunking is no longer handled in this function

  it('should handle scraping failure gracefully', async () => {
    // Arrange
    const taskId = 'test-task-id';
    const mockTask: IResearchTask = mockResearchTask({ id: taskId, canDiscoverLinks: true });

    const scrapingError = new Error('Failed to fetch');
    (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValue(mockTask);
    (mockResearchTaskRepo.findById as Mock).mockResolvedValue(mockTask);
    (adapters.scraper.fetch as Mock).mockRejectedValue(scrapingError);

    // Act & Assert
    // Error should be thrown after marking task as FAILED
    await expect(process(mockUser, { id: taskId }, adapters)).rejects.toThrow('Failed to fetch');

    // Verify task was marked as FAILED before throwing
    expect(mockResearchTaskRepo.update).toHaveBeenCalledWith({
      id: mockTask.id,
      status: ResearchTaskStatus.FAILED,
      statusFailedMessage: 'Failed to fetch',
      statusFailedAt: expect.any(Date),
    });

    // Verify client was notified of failure
    expect(adapters.jobs.researchTasks.sendToClient).toHaveBeenCalledWith(
      expect.objectContaining({
        status: ResearchTaskStatus.FAILED,
      }),
      expect.objectContaining({
        status: 'failed',
        currentStep: '❌ Task failed: Failed to fetch',
      })
    );
  });

  it('should process task without link discovery when canDiscoverLinks is false', async () => {
    // Arrange
    const taskId = 'test-task-id';
    const mockTask: IResearchTask = mockResearchTask({
      id: taskId,
      canDiscoverLinks: false,
      urls: ['https://example.com'],
    });

    const mockMarkdownContent = '# Scraped Title\nTest content';
    const mockFabFile = {
      id: 'mock-fab-file-id',
      fileName: `${mockTask.title} (2/1).md`, // Updated to match new naming pattern
      mimeType: 'text/markdown',
      fileSize: Buffer.byteLength(mockMarkdownContent, 'utf8'),
      type: KnowledgeType.TEXT,
      content: mockMarkdownContent,
    };

    (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValue(mockTask);
    (mockResearchTaskRepo.findById as Mock).mockResolvedValue(mockTask);
    (mockResearchDataRepo.findByResearchAgentIdAndResearchTaskId as Mock).mockResolvedValue(null); // <-- Ensure returns null
    (fabFilesService.createFabFile as Mock).mockResolvedValue(mockFabFile);
    (adapters.scraper.fetch as Mock).mockResolvedValue({ rawHtml: mockMarkdownContent, metadata: {} });
    // Act
    await expect(process(mockUser, { id: taskId }, adapters)).resolves.toEqual({ completedDeepResearch: false });

    // Assert
    // Check that discoveredLinks is an empty array when canDiscoverLinks is false
    expect(mockTask).toHaveProperty('discoveredLinks', []);
    expect(mockResearchTaskRepo.update).toHaveBeenCalledWith({
      id: mockTask.id,
      status: ResearchTaskStatus.COMPLETED,
      statusCompletedAt: expect.any(Date),
    });
    expect(mockLLM.complete).not.toHaveBeenCalled();
    expect(fabFilesService.createFabFile).toHaveBeenCalledWith(
      mockTask.userId,
      {
        fileName: `${mockTask.title} (2/1).md`, // Updated to match new naming pattern
        mimeType: 'text/markdown',
        fileSize: Buffer.byteLength(mockMarkdownContent, 'utf8'),
        type: KnowledgeType.TEXT,
        content: mockMarkdownContent,
        tags: [],
        organizationId: undefined,
      },
      { db: adapters.db, storage: adapters.storage, dropRefusedPrefixArmJoins: true }
    );
    expect(mockResearchDataRepo.create).toHaveBeenCalledWith({
      fabFileId: mockFabFile.id,
      researchAgentId: mockTask.researchAgentId,
      researchTaskId: mockTask.id,
      organizationId: mockTask.organizationId,
      metaData: { url: 'https://example.com' },
      url: 'https://example.com',
      userId: mockTask.userId,
    });
  });

  // Periodic task scheduling tests removed - completion is no longer handled in this function

  // Periodic task scheduling test removed - completion is no longer handled in this function

  // LLM failure handling test removed - LLM processing is no longer handled in this function

  it('should handle unsupported research task type gracefully', async () => {
    const taskId = 'test-task-id';
    const mockTask: IResearchTask = mockResearchTask({ id: taskId, type: ResearchTaskType.SALESFORCE });

    (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValue(mockTask);
    (mockResearchTaskRepo.findById as Mock).mockResolvedValue(mockTask);

    // Act & Assert
    // Error should be thrown after marking task as FAILED
    await expect(process(mockUser, { id: taskId }, adapters)).rejects.toThrow(
      'Unsupported research task type: salesforce'
    );

    // Verify task was marked as FAILED before throwing
    const failedTask = {
      id: mockTask.id,
      status: ResearchTaskStatus.FAILED,
      statusFailedMessage: 'Unsupported research task type: salesforce',
      statusFailedAt: expect.any(Date),
    };
    expect(mockResearchTaskRepo.update).toHaveBeenCalledWith(failedTask);

    // Verify client was notified of failure
    expect(adapters.jobs.researchTasks.sendToClient).toHaveBeenCalledWith(
      expect.objectContaining({
        status: ResearchTaskStatus.FAILED,
      }),
      expect.objectContaining({
        status: 'failed',
        currentStep: '❌ Task failed: Unsupported research task type: salesforce',
      })
    );
  });

  // JSON parsing test removed - LLM processing is no longer handled in this function

  it('should allow processing research task that is already in processing state', async () => {
    // Arrange
    const taskId = 'test-task-id';
    const mockTask = mockResearchTask({
      id: taskId,
      status: ResearchTaskStatus.PROCESSING, // This should now be allowed
      urls: ['https://example.com'],
    });
    const mockMarkdownContent = '# Scraped Title\nTest content';
    const mockFabFile = {
      id: 'mock-fab-file-id',
      fileName: mockTask.title,
      mimeType: 'text/markdown',
      fileSize: Buffer.byteLength(mockMarkdownContent, 'utf8'),
      type: KnowledgeType.TEXT,
      content: mockMarkdownContent,
      filePath: '/path/to/file',
    };

    mockResearchTaskRepo.findByIdAndUserId.mockResolvedValue(mockTask);
    mockResearchTaskRepo.findById.mockResolvedValue(mockTask);
    (mockResearchDataRepo.findByResearchAgentIdAndResearchTaskId as Mock).mockResolvedValue(null);
    (adapters.scraper.fetch as Mock).mockResolvedValue({ rawHtml: mockMarkdownContent, metadata: {} });
    (fabFilesService.createFabFile as Mock).mockResolvedValue(mockFabFile);
    (mockLLM.complete as Mock).mockImplementation(async (_messages, cb) => {
      await cb(JSON.stringify([]));
    });

    // Act - Should now succeed instead of throwing error
    await process(mockUser, { id: taskId }, adapters);

    // Assert - Verify task was processed successfully
    expect(mockTask).toHaveProperty('discoveredLinks', []);
    expect(mockResearchTaskRepo.update).toHaveBeenCalledWith({
      id: mockTask.id,
      status: ResearchTaskStatus.COMPLETED,
      statusCompletedAt: expect.any(Date),
    });
  });

  // Link filtering and downloading test removed - file downloading is no longer handled in this function

  it('should process multiple URLs in a research task successfully', async () => {
    // Arrange
    const taskId = 'test-task-id';
    const mockTask: IResearchTask = mockResearchTask({
      id: taskId,
      canDiscoverLinks: false, // Keep it simple without link discovery
      urls: ['https://example.com', 'https://test.com', 'https://demo.com'],
    });

    const mockMarkdownContent = '# Scraped Title\nTest content';
    const mockFiles = [
      {
        id: 'mock-fab-file-1',
        fileName: `${mockTask.title} (2/3).md`,
        mimeType: 'text/markdown',
        fileSize: Buffer.byteLength(mockMarkdownContent, 'utf8'),
        type: KnowledgeType.TEXT,
        content: mockMarkdownContent,
      },
      {
        id: 'mock-fab-file-2',
        fileName: `${mockTask.title} (3/3).md`,
        mimeType: 'text/markdown',
        fileSize: Buffer.byteLength(mockMarkdownContent, 'utf8'),
        type: KnowledgeType.TEXT,
        content: mockMarkdownContent,
      },
      {
        id: 'mock-fab-file-3',
        fileName: `${mockTask.title} (4/3).md`,
        mimeType: 'text/markdown',
        fileSize: Buffer.byteLength(mockMarkdownContent, 'utf8'),
        type: KnowledgeType.TEXT,
        content: mockMarkdownContent,
      },
    ];

    (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValue(mockTask);
    (mockResearchTaskRepo.findById as Mock).mockResolvedValue(mockTask);
    (mockResearchDataRepo.findByResearchAgentIdAndResearchTaskId as Mock).mockResolvedValue(null);

    // Mock fabFilesService to return different files for each call
    let callCount = 0;
    (fabFilesService.createFabFile as Mock).mockImplementation(async () => {
      const file = mockFiles[callCount];
      callCount++;
      return file;
    });

    (adapters.scraper.fetch as Mock).mockResolvedValue({ rawHtml: mockMarkdownContent, metadata: {} });

    // Act
    await process(mockUser, { id: taskId }, adapters);

    // Assert
    expect(mockResearchTaskRepo.findByIdAndUserId).toHaveBeenCalledWith(taskId, mockUser.id);

    // Verify scraper.fetch was called for each URL
    expect(adapters.scraper.fetch).toHaveBeenCalledTimes(3);
    expect(adapters.scraper.fetch).toHaveBeenNthCalledWith(1, 'https://example.com');
    expect(adapters.scraper.fetch).toHaveBeenNthCalledWith(2, 'https://test.com');
    expect(adapters.scraper.fetch).toHaveBeenNthCalledWith(3, 'https://demo.com');

    // Verify createFabFile was called for each URL with proper file naming
    expect(fabFilesService.createFabFile).toHaveBeenCalledTimes(3);
    expect(fabFilesService.createFabFile).toHaveBeenNthCalledWith(
      1,
      mockTask.userId,
      expect.objectContaining({
        fileName: `${mockTask.title} (2/3).md`,
        mimeType: 'text/markdown',
        content: mockMarkdownContent,
        type: KnowledgeType.TEXT,
        tags: [],
      }),
      { db: adapters.db, storage: adapters.storage, dropRefusedPrefixArmJoins: true }
    );
    expect(fabFilesService.createFabFile).toHaveBeenNthCalledWith(
      2,
      mockTask.userId,
      expect.objectContaining({
        fileName: `${mockTask.title} (3/3).md`,
      }),
      { db: adapters.db, storage: adapters.storage, dropRefusedPrefixArmJoins: true }
    );
    expect(fabFilesService.createFabFile).toHaveBeenNthCalledWith(
      3,
      mockTask.userId,
      expect.objectContaining({
        fileName: `${mockTask.title} (4/3).md`,
      }),
      { db: adapters.db, storage: adapters.storage, dropRefusedPrefixArmJoins: true }
    );

    // Verify research data was created for each file
    expect(mockResearchDataRepo.create).toHaveBeenCalledTimes(3);

    // Verify final status (completion is no longer handled in this function)
    expect(mockTask).toHaveProperty('discoveredLinks', []);
    expect(mockResearchTaskRepo.update).toHaveBeenCalledWith({
      id: mockTask.id,
      status: ResearchTaskStatus.COMPLETED,
      statusCompletedAt: expect.any(Date),
    });
  });

  it('should not pass the task organizationId to createFabFile (the owner derives from the lake)', async () => {
    // Arrange
    const taskId = 'test-task-id';
    const organizationId = 'test-organization-id';
    const mockTask = mockResearchTask({
      id: taskId,
      organizationId,
      canDiscoverLinks: false,
      urls: ['https://example.com'],
    });
    const mockMarkdownContent = '# Scraped Title\nTest content';
    const mockFabFile = {
      id: 'mock-fab-file-id',
      fileName: mockTask.title,
      mimeType: 'text/markdown',
      fileSize: Buffer.byteLength(mockMarkdownContent, 'utf8'),
      type: KnowledgeType.TEXT,
      content: mockMarkdownContent,
      organizationId,
    };

    (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValue(mockTask);
    (mockResearchTaskRepo.findById as Mock).mockResolvedValue(mockTask);
    (mockResearchDataRepo.findByResearchAgentIdAndResearchTaskId as Mock).mockResolvedValue(null);
    (fabFilesService.createFabFile as Mock).mockResolvedValue(mockFabFile);
    (adapters.scraper.fetch as Mock).mockResolvedValue({ rawHtml: mockMarkdownContent, metadata: {} });

    // Act
    await process(mockUser, { id: taskId }, adapters);

    // Assert
    expect(fabFilesService.createFabFile).toHaveBeenCalledWith(
      mockTask.userId,
      expect.objectContaining({
        fileName: `${mockTask.title} (2/1).md`,
        mimeType: 'text/markdown',
        fileSize: Buffer.byteLength(mockMarkdownContent, 'utf8'),
        type: KnowledgeType.TEXT,
        content: mockMarkdownContent,
        tags: [],
      }),
      { db: adapters.db, storage: adapters.storage, dropRefusedPrefixArmJoins: true }
    );
  });

  // TAGGING TESTS
  it('should apply existing tag when research task has fileTagId', async () => {
    // Arrange
    const taskId = 'test-task-id';
    const fileTagId = 'existing-tag-id';
    const mockTag = {
      id: fileTagId,
      name: 'Research Tag',
      userId: mockUser.id,
    };
    const mockTask = mockResearchTask({
      id: taskId,
      fileTagId,
      canDiscoverLinks: false,
      urls: ['https://example.com'],
    });
    const mockMarkdownContent = '# Scraped Title\nTest content';
    const mockFabFile = {
      id: 'mock-fab-file-id',
      fileName: mockTask.title,
      mimeType: 'text/markdown',
      fileSize: Buffer.byteLength(mockMarkdownContent, 'utf8'),
      type: KnowledgeType.TEXT,
      content: mockMarkdownContent,
    };

    (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValue(mockTask);
    (mockResearchTaskRepo.findById as Mock).mockResolvedValue(mockTask);
    (mockResearchDataRepo.findByResearchAgentIdAndResearchTaskId as Mock).mockResolvedValue(null);
    (mockFileTagRepo.findByIdAndUserId as Mock).mockResolvedValue(mockTag);
    (fabFilesService.createFabFile as Mock).mockResolvedValue(mockFabFile);
    (adapters.scraper.fetch as Mock).mockResolvedValue({ rawHtml: mockMarkdownContent, metadata: {} });

    // Act
    await process(mockUser, { id: taskId }, adapters);

    // Assert
    expect(mockFileTagRepo.findByIdAndUserId).toHaveBeenCalledWith(fileTagId, mockUser.id);
    expect(fabFilesService.createFabFile).toHaveBeenCalledWith(
      mockTask.userId,
      expect.objectContaining({
        tags: [{ name: 'Research Tag', strength: 1.0 }],
      }),
      { db: adapters.db, storage: adapters.storage, dropRefusedPrefixArmJoins: true }
    );
  });

  it('should create new tag when research task has autoGeneratedTag that does not exist', async () => {
    // Arrange
    const taskId = 'test-task-id';
    const autoGeneratedTag = {
      name: 'New Research Tag',
      icon: 'tag',
      color: '#FF5733',
    };
    const mockTask = mockResearchTask({
      id: taskId,
      autoGeneratedTag,
      canDiscoverLinks: false,
      urls: ['https://example.com'],
    });
    const mockMarkdownContent = '# Scraped Title\nTest content';
    const mockFabFile = {
      id: 'mock-fab-file-id',
      fileName: mockTask.title,
      mimeType: 'text/markdown',
      fileSize: Buffer.byteLength(mockMarkdownContent, 'utf8'),
      type: KnowledgeType.TEXT,
      content: mockMarkdownContent,
    };
    const mockCreatedTag = {
      id: 'new-tag-id',
      name: 'New Research Tag',
      icon: 'tag',
      color: '#FF5733',
      userId: mockUser.id,
    };

    (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValue(mockTask);
    (mockResearchTaskRepo.findById as Mock).mockResolvedValue(mockTask);
    (mockResearchDataRepo.findByResearchAgentIdAndResearchTaskId as Mock).mockResolvedValue(null);
    (fabFilesService.createFabFile as Mock).mockResolvedValue(mockFabFile);
    (adapters.scraper.fetch as Mock).mockResolvedValue({ rawHtml: mockMarkdownContent, metadata: {} });

    (tagService.createFileTag as Mock).mockResolvedValue(mockCreatedTag);

    // Act
    await process(mockUser, { id: taskId }, adapters);

    // Assert
    // createFileTag IS the find-or-create - it folds case, so resolving an existing document is its
    // job, not this caller's. Pre-checking here for an exact name would report a reuse as "created"
    // and would miss a name the user holds in another casing.
    expect(tagService.createFileTag).toHaveBeenCalledWith(mockUser.id, autoGeneratedTag, adapters);
    expect(fabFilesService.createFabFile).toHaveBeenCalledWith(
      mockTask.userId,
      expect.objectContaining({
        tags: [{ name: 'New Research Tag', strength: 1.0 }],
      }),
      { db: adapters.db, storage: adapters.storage, dropRefusedPrefixArmJoins: true }
    );
  });

  it('should reuse existing tag when research task has autoGeneratedTag that already exists', async () => {
    // Arrange
    const taskId = 'test-task-id';
    const autoGeneratedTag = {
      name: 'Existing Research Tag',
      icon: 'tag',
      color: '#FF5733',
    };
    const mockTask = mockResearchTask({
      id: taskId,
      autoGeneratedTag,
      canDiscoverLinks: false,
      urls: ['https://example.com'],
    });
    const mockMarkdownContent = '# Scraped Title\nTest content';
    const mockFabFile = {
      id: 'mock-fab-file-id',
      fileName: mockTask.title,
      mimeType: 'text/markdown',
      fileSize: Buffer.byteLength(mockMarkdownContent, 'utf8'),
      type: KnowledgeType.TEXT,
      content: mockMarkdownContent,
    };
    const mockExistingTag = {
      id: 'existing-tag-id',
      name: 'Existing Research Tag',
      icon: 'tag',
      color: '#FF5733',
      userId: mockUser.id,
    };

    (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValue(mockTask);
    (mockResearchTaskRepo.findById as Mock).mockResolvedValue(mockTask);
    (mockResearchDataRepo.findByResearchAgentIdAndResearchTaskId as Mock).mockResolvedValue(null);
    (fabFilesService.createFabFile as Mock).mockResolvedValue(mockFabFile);
    (adapters.scraper.fetch as Mock).mockResolvedValue({ rawHtml: mockMarkdownContent, metadata: {} });

    (tagService.createFileTag as Mock).mockResolvedValue(mockExistingTag);

    // Act
    await process(mockUser, { id: taskId }, adapters);

    // Assert
    // The reuse happens inside createFileTag; what this layer owes is applying what came back
    // rather than a freshly minted document.
    expect(tagService.createFileTag).toHaveBeenCalledWith(mockUser.id, autoGeneratedTag, adapters);
    expect(fabFilesService.createFabFile).toHaveBeenCalledWith(
      mockTask.userId,
      expect.objectContaining({
        tags: [{ name: 'Existing Research Tag', strength: 1.0 }],
      }),
      { db: adapters.db, storage: adapters.storage, dropRefusedPrefixArmJoins: true }
    );
  });

  it('should handle missing fileTagId gracefully', async () => {
    // Arrange
    const taskId = 'test-task-id';
    const fileTagId = 'non-existent-tag-id';
    const mockTask = mockResearchTask({
      id: taskId,
      fileTagId,
      canDiscoverLinks: false,
      urls: ['https://example.com'],
    });
    const mockMarkdownContent = '# Scraped Title\nTest content';
    const mockFabFile = {
      id: 'mock-fab-file-id',
      fileName: mockTask.title,
      mimeType: 'text/markdown',
      fileSize: Buffer.byteLength(mockMarkdownContent, 'utf8'),
      type: KnowledgeType.TEXT,
      content: mockMarkdownContent,
    };

    (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValue(mockTask);
    (mockResearchTaskRepo.findById as Mock).mockResolvedValue(mockTask);
    (mockResearchDataRepo.findByResearchAgentIdAndResearchTaskId as Mock).mockResolvedValue(null);
    (mockFileTagRepo.findByIdAndUserId as Mock).mockResolvedValue(null);
    (fabFilesService.createFabFile as Mock).mockResolvedValue(mockFabFile);
    (adapters.scraper.fetch as Mock).mockResolvedValue({ rawHtml: mockMarkdownContent, metadata: {} });

    // Act
    await process(mockUser, { id: taskId }, adapters);

    // Assert
    expect(mockFileTagRepo.findByIdAndUserId).toHaveBeenCalledWith(fileTagId, mockUser.id);
    expect(fabFilesService.createFabFile).toHaveBeenCalledWith(
      mockTask.userId,
      expect.objectContaining({
        tags: [], // No tags should be applied
      }),
      { db: adapters.db, storage: adapters.storage, dropRefusedPrefixArmJoins: true }
    );
    expect(mockLogger.info).toHaveBeenCalledWith(
      `🏷️ [TAG_NOT_FOUND] Tag ${fileTagId} not found for user ${mockUser.id}`
    );
  });

  // Tag application to downloaded files test removed - file downloading is no longer handled in this function

  it('should skip creating research data when URL already exists for research task', async () => {
    // Arrange
    const taskId = 'test-task-id';
    const mockTask = mockResearchTask({
      id: taskId,
      canDiscoverLinks: false,
      urls: ['https://example.com'],
    });
    const mockMarkdownContent = '# Scraped Title\\nTest content';
    const mockFabFile = {
      id: 'mock-fab-file-id',
      fileName: `${mockTask.title} (1/1).md`,
      mimeType: 'text/markdown',
      fileSize: Buffer.byteLength(mockMarkdownContent, 'utf8'),
      type: KnowledgeType.TEXT,
      content: mockMarkdownContent,
    };

    (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValue(mockTask);
    (mockResearchTaskRepo.findById as Mock).mockResolvedValue(mockTask);
    (mockResearchDataRepo.existsByUrlAndResearchTaskId as Mock).mockResolvedValue(true); // URL already exists
    (fabFilesService.createFabFile as Mock).mockResolvedValue(mockFabFile);
    (adapters.scraper.fetch as Mock).mockResolvedValue({ rawHtml: mockMarkdownContent, metadata: {} });

    // Act
    await process(mockUser, { id: taskId }, adapters);

    // Assert
    expect(mockResearchDataRepo.existsByUrlAndResearchTaskId).toHaveBeenCalledWith('https://example.com', mockTask.id);
    expect(mockResearchDataRepo.create).not.toHaveBeenCalled(); // Should not create research data if it already exists
  });

  it('should apply the research tag to every file it creates', async () => {
    // Arrange
    const taskId = 'test-task-id';
    const fileTagId = 'test-tag-id';
    const mockTag = {
      id: fileTagId,
      name: 'Research Tag',
      userId: mockUser.id,
    };
    const mockTask = mockResearchTask({
      id: taskId,
      fileTagId,
      canDiscoverLinks: false,
      urls: ['https://example.com', 'https://test.com', 'https://demo.com'],
    });

    const mockMarkdownContent = '# Scraped Title\nTest content';
    const mockFiles = [
      {
        id: 'file-1',
        fileName: `${mockTask.title} (1/3).md`,
        mimeType: 'text/markdown',
        fileSize: Buffer.byteLength(mockMarkdownContent, 'utf8'),
        type: KnowledgeType.TEXT,
        content: mockMarkdownContent,
      },
      {
        id: 'file-2',
        fileName: `${mockTask.title} (2/3).md`,
        mimeType: 'text/markdown',
        fileSize: Buffer.byteLength(mockMarkdownContent, 'utf8'),
        type: KnowledgeType.TEXT,
        content: mockMarkdownContent,
      },
      {
        id: 'file-3',
        fileName: `${mockTask.title} (3/3).md`,
        mimeType: 'text/markdown',
        fileSize: Buffer.byteLength(mockMarkdownContent, 'utf8'),
        type: KnowledgeType.TEXT,
        content: mockMarkdownContent,
      },
    ];

    (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValue(mockTask);
    (mockResearchTaskRepo.findById as Mock).mockResolvedValue(mockTask);
    (mockResearchDataRepo.findByResearchAgentIdAndResearchTaskId as Mock).mockResolvedValue(null);
    (mockFileTagRepo.findByIdAndUserId as Mock).mockResolvedValue(mockTag);
    (adapters.scraper.fetch as Mock).mockResolvedValue({ rawHtml: mockMarkdownContent, metadata: {} });

    // Mock fabFilesService to return different files for each call
    let callCount = 0;
    (fabFilesService.createFabFile as Mock).mockImplementation(async () => {
      const file = mockFiles[callCount];
      callCount++;
      return file;
    });

    // Act
    await process(mockUser, { id: taskId }, adapters);

    // Assert
    expect(fabFilesService.createFabFile).toHaveBeenCalledTimes(3);

    // Verify all files have tags applied
    expect(fabFilesService.createFabFile).toHaveBeenNthCalledWith(
      1,
      mockTask.userId,
      expect.objectContaining({
        tags: [{ name: 'Research Tag', strength: 1.0 }],
      }),
      { db: adapters.db, storage: adapters.storage, dropRefusedPrefixArmJoins: true }
    );
  });

  describe('Progress Tracking', () => {
    it('should send progress updates within 0-40% range for single URL', async () => {
      // Arrange
      const taskId = 'test-task-id';
      const mockTask = mockResearchTask({
        id: taskId,
        urls: ['https://example.com'],
        canDiscoverLinks: false,
      });
      const mockMarkdownContent = '# Test Content';
      const mockFabFile = {
        id: 'mock-fab-file-id',
        fileName: `${mockTask.title} (2/1).md`,
        mimeType: 'text/markdown',
        content: mockMarkdownContent,
      };

      (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValue(mockTask);
      (mockResearchTaskRepo.findById as Mock).mockResolvedValue(mockTask);
      (adapters.scraper.fetch as Mock).mockResolvedValue({ rawHtml: mockMarkdownContent, metadata: {} });
      (fabFilesService.createFabFile as Mock).mockResolvedValue(mockFabFile);

      // Act
      await process(mockUser, { id: taskId }, adapters);

      // Assert
      expect(mockSendStatusUpdate).toHaveBeenCalled();

      expect(createSendStatusUpdate).toHaveBeenCalledWith(
        mockTask,
        expect.anything(), // queueRunner
        expect.any(Function), // wrapped sendToClient
        mockLogger,
        expect.objectContaining({
          baseProgress: 0,
          maxProgress: 100, // Should be 100 when canDiscoverLinks is false
        })
      );
    });

    it('tells the user when a re-crawl keeps the previous copy because storage is full', async () => {
      const taskId = 'test-task-id';
      const mockTask = mockResearchTask({ id: taskId, urls: ['https://example.com'], canDiscoverLinks: false });
      (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValue(mockTask);
      (mockResearchTaskRepo.findById as Mock).mockResolvedValue(mockTask);
      (adapters.scraper.fetch as Mock).mockResolvedValue({ rawHtml: '# Test Content', metadata: {} });
      (findOrUpdateExistingResearchData as any).mockResolvedValue({
        file: { id: 'existing-file-id', fileName: 'existing.md' },
        researchData: { id: 'existing-research-data-id' },
        storageLimitReached: true,
      });

      await process(mockUser, { id: taskId }, adapters);

      expect(mockSendStatusUpdate).toHaveBeenCalledWith(
        '\u26a0\ufe0f [1/1] Storage limit reached: kept the previous copy of https://example.com',
        0
      );
      expect(mockResearchTaskRepo.addWarning).toHaveBeenCalledWith(
        taskId,
        'Storage limit reached: kept the previous copy of https://example.com'
      );
    });

    it('creates a fresh file and relinks the research data when the linked file has another owner', async () => {
      const taskId = 'test-task-id';
      const mockTask = mockResearchTask({ id: taskId, urls: ['https://example.com'], canDiscoverLinks: false });
      (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValue(mockTask);
      (mockResearchTaskRepo.findById as Mock).mockResolvedValue(mockTask);
      (adapters.scraper.fetch as Mock).mockResolvedValue({ rawHtml: '# Test Content', metadata: {} });
      vi.mocked(findOrUpdateExistingResearchData).mockResolvedValue({
        file: null,
        researchData: { id: 'legacy-research-data-id' },
        storageLimitReached: false,
      });
      (fabFilesService.createFabFile as Mock).mockResolvedValue({ id: 'fresh-file-id', fileName: 'fresh.md' });

      await process(mockUser, { id: taskId }, adapters);

      expect(fabFilesService.createFabFile).toHaveBeenCalledWith(mockUser.id, expect.anything(), expect.anything());
      expect(mockResearchDataRepo.update).toHaveBeenCalledWith({
        id: 'legacy-research-data-id',
        fabFileId: 'fresh-file-id',
      });
    });

    it('clears the previous run warnings when a run starts', async () => {
      const taskId = 'test-task-id';
      const mockTask = mockResearchTask({ id: taskId, urls: ['https://example.com'], canDiscoverLinks: false });
      (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValue({ ...mockTask, warnings: ['old'] });
      (mockResearchTaskRepo.findById as Mock).mockResolvedValue(mockTask);
      (adapters.scraper.fetch as Mock).mockResolvedValue({ rawHtml: '# Test Content', metadata: {} });

      await process(mockUser, { id: taskId }, adapters);

      expect(mockResearchTaskRepo.update.mock.calls[0][0]).toStrictEqual({
        id: taskId,
        status: ResearchTaskStatus.PROCESSING,
        warnings: [],
      });
    });

    it('sends no storage message when a re-crawl fits', async () => {
      const taskId = 'test-task-id';
      const mockTask = mockResearchTask({ id: taskId, urls: ['https://example.com'], canDiscoverLinks: false });
      (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValue(mockTask);
      (mockResearchTaskRepo.findById as Mock).mockResolvedValue(mockTask);
      (adapters.scraper.fetch as Mock).mockResolvedValue({ rawHtml: '# Test Content', metadata: {} });
      (findOrUpdateExistingResearchData as any).mockResolvedValue({
        file: { id: 'existing-file-id', fileName: 'existing.md' },
        researchData: { id: 'existing-research-data-id' },
        storageLimitReached: false,
      });

      await process(mockUser, { id: taskId }, adapters);

      expect(mockSendStatusUpdate).not.toHaveBeenCalledWith(
        expect.stringContaining('Storage limit'),
        expect.anything()
      );
      expect(mockResearchTaskRepo.addWarning).not.toHaveBeenCalled();
    });

    it('should distribute progress evenly across multiple URLs within 0-40% range', async () => {
      // Arrange
      const taskId = 'test-task-id';
      const mockTask = mockResearchTask({
        id: taskId,
        urls: ['https://example.com', 'https://test.com'],
        canDiscoverLinks: false,
      });
      const mockMarkdownContent = '# Test Content';
      const mockFabFile = {
        id: 'mock-fab-file-id',
        fileName: `${mockTask.title} (1/2).md`,
        mimeType: 'text/markdown',
        content: mockMarkdownContent,
      };

      (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValue(mockTask);
      (mockResearchTaskRepo.findById as Mock).mockResolvedValue(mockTask);
      (adapters.scraper.fetch as Mock).mockResolvedValue({ rawHtml: mockMarkdownContent, metadata: {} });
      (fabFilesService.createFabFile as Mock).mockResolvedValue(mockFabFile);

      // Act
      await process(mockUser, { id: taskId }, adapters);

      // Assert
      expect(mockSendStatusUpdate).toHaveBeenCalled();

      // Verify createSendStatusUpdate was called once (shared across all URLs)
      expect(createSendStatusUpdate).toHaveBeenCalledTimes(1);
    });

    it('should include URL index in status messages', async () => {
      // Arrange
      const taskId = 'test-task-id';
      const mockTask = mockResearchTask({
        id: taskId,
        urls: ['https://example.com', 'https://test.com'],
        canDiscoverLinks: false,
      });
      const mockMarkdownContent = '# Test Content';
      const mockFabFile = {
        id: 'mock-fab-file-id',
        fileName: `${mockTask.title} (1/2).md`,
        mimeType: 'text/markdown',
        content: mockMarkdownContent,
      };

      (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValue(mockTask);
      (mockResearchTaskRepo.findById as Mock).mockResolvedValue(mockTask);
      (adapters.scraper.fetch as Mock).mockResolvedValue({ rawHtml: mockMarkdownContent, metadata: {} });
      (fabFilesService.createFabFile as Mock).mockResolvedValue(mockFabFile);

      // Act
      await process(mockUser, { id: taskId }, adapters);

      // Assert
      expect(mockSendStatusUpdate).toHaveBeenCalled();

      // Verify createSendStatusUpdate was called with wrapped sendToClient that includes URL indexing
      const createCalls = (createSendStatusUpdate as any).mock.calls;
      expect(createCalls.length).toBeGreaterThan(0);

      // Check that wrapped sendToClient function exists
      expect(createCalls[0][2]).toBeTypeOf('function');
    });

    it('should handle sendToClient errors gracefully', async () => {
      // Arrange
      const taskId = 'test-task-id';
      const mockTask = mockResearchTask({
        id: taskId,
        urls: ['https://example.com'],
        canDiscoverLinks: false,
      });
      const mockMarkdownContent = '# Test Content';
      const mockFabFile = {
        id: 'mock-fab-file-id',
        fileName: `${mockTask.title} (1/1).md`,
        mimeType: 'text/markdown',
        content: mockMarkdownContent,
      };

      (mockResearchTaskRepo.findByIdAndUserId as Mock).mockResolvedValue(mockTask);
      (mockResearchTaskRepo.findById as Mock).mockResolvedValue(mockTask);
      (adapters.scraper.fetch as Mock).mockResolvedValue({ rawHtml: mockMarkdownContent, metadata: {} });
      (fabFilesService.createFabFile as Mock).mockResolvedValue(mockFabFile);
      (adapters.jobs.researchTasks.sendToClient as Mock).mockRejectedValue(new Error('WebSocket error'));

      // Act
      await process(mockUser, { id: taskId }, adapters);

      // Assert
      expect(mockSendStatusUpdate).toHaveBeenCalled();

      // Process should still complete successfully even with sendToClient errors
      expect(fabFilesService.createFabFile).toHaveBeenCalled();
    });
  });
});
