import { describe, it, expect, beforeEach, Mock, vi } from 'vitest';

vi.mock('../tagService', () => ({ createFileTag: vi.fn() }));

import {
  findExistingResearchData,
  findOrUpdateExistingResearchData,
  hasOrganizationContext,
  getResearchDataScope,
  createSendStatusUpdate,
  prepareTagsForResearchTask,
} from './utils';
import * as tagService from '../tagService';
import {
  IResearchData,
  IResearchTaskScrape,
  IUserDocument,
  BadRequestError,
  ResearchTaskType,
  ResearchTaskExecutionType,
  ResearchTaskStatus,
} from '@bike4mind/common';

describe('findExistingResearchData utils', () => {
  const mockUser: IUserDocument = {
    id: 'test-user-123',
    email: 'test@example.com',
    name: 'Test User',
  } as IUserDocument;

  const mockResearchTaskWithOrganization: IResearchTaskScrape = {
    id: 'task-123',
    userId: 'test-user-123',
    researchAgentId: 'agent-123',
    organizationId: 'org-123',
    title: 'Test Task',
    description: 'Test Description',
    type: ResearchTaskType.SCRAPE,
    executionType: ResearchTaskExecutionType.ON_DEMAND,
    status: ResearchTaskStatus.PENDING,
    urls: ['https://example.com'],
    canDiscoverLinks: true,
    discoveredLinks: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const mockResearchTaskWithoutOrganization: IResearchTaskScrape = {
    ...mockResearchTaskWithOrganization,
    organizationId: undefined,
  };

  const mockResearchData: IResearchData = {
    id: 'research-data-123',
    researchTaskId: 'task-123',
    researchAgentId: 'agent-123',
    fabFileId: 'file-123',
    organizationId: 'org-123',
    metaData: { url: 'https://example.com' },
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const mockFabFile = {
    id: 'file-123',
    userId: 'test-user-123',
    storageChargedAt: new Date('2026-01-01T00:00:00Z'),
    filePath: 'test/path/file.md',
    fileName: 'test-file.md',
    fileSize: 1024,
    mimeType: 'text/markdown',
    // Research content is non-image, so objectCreated resolves it to 'clean' immediately on
    // upload; a re-crawl therefore always sees a scanned file. The serve gate fail-closes on
    // ALL mime types until 'clean', so the fixture must carry it to re-mint.
    moderationStatus: 'clean',
    fileUrl: 'https://s3.example.com/signed-url',
    fileUrlExpireAt: new Date(Date.now() + 3600000),
    updatedAt: new Date(),
  };

  let mockResearchDataRepo: any;
  let mockFabFilesRepo: any;
  let mockStorage: any;
  let mockUsersRepo: { findById: Mock; incrementCurrentStorage: Mock };
  let mockLogger: { info: Mock; error: Mock; warn: Mock };
  let adapters: any;

  beforeEach(() => {
    mockResearchDataRepo = {
      findByMetadataUrlAndOrganizationId: vi.fn(),
      findByMetadataUrlAndUserId: vi.fn(),
      findByUrlAndOrganizationId: vi.fn(),
      findByUrlAndUserIdAndOrganizationId: vi.fn(),
      findByUrlAndUserId: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      findById: vi.fn(),
      findAll: vi.fn(),
      delete: vi.fn(),
      findAllByResearchTaskId: vi.fn(),
      findAllByResearchAgentId: vi.fn(),
      deleteAllByResearchTaskId: vi.fn(),
      deleteByFabFileId: vi.fn(),
      findByResearchAgentIdAndResearchTaskId: vi.fn(),
      findAllByResearchTaskIdWithFiles: vi.fn(),
      findByIdAndResearchAgentId: vi.fn(),
    };

    mockFabFilesRepo = {
      findById: vi.fn(),
      update: vi.fn(),
      commitContentRewrite: vi.fn(),
      findChargeState: vi.fn((id: string) => mockFabFilesRepo.findById(id)),
    };
    mockUsersRepo = { findById: vi.fn(), incrementCurrentStorage: vi.fn() };

    mockStorage = {
      upload: vi.fn(),
      generateSignedUrl: vi.fn(),
    };

    mockLogger = {
      info: vi.fn(),
      error: vi.fn(),
      warn: vi.fn(),
    };

    adapters = {
      db: {
        researchDatas: mockResearchDataRepo,
        fabFiles: mockFabFilesRepo,
        users: mockUsersRepo,
      },
      storage: mockStorage,
    };

    vi.clearAllMocks();
  });

  describe('findExistingResearchData', () => {
    it('should use organization-based lookup when organizationId exists', async () => {
      // Arrange
      mockResearchDataRepo.findByUrlAndUserIdAndOrganizationId.mockResolvedValue(mockResearchData);

      // Act
      const result = await findExistingResearchData(
        'https://example.com',
        mockResearchTaskWithOrganization,
        mockUser,
        mockResearchDataRepo
      );

      // Assert
      expect(mockResearchDataRepo.findByUrlAndUserIdAndOrganizationId).toHaveBeenCalledWith(
        'https://example.com',
        'test-user-123',
        'org-123'
      );
      expect(mockResearchDataRepo.findByUrlAndUserId).not.toHaveBeenCalled();
      expect(result).toEqual(mockResearchData);
    });

    it('should use user-based lookup when organizationId does not exist', async () => {
      // Arrange
      mockResearchDataRepo.findByUrlAndUserId.mockResolvedValue(mockResearchData);

      // Act
      const result = await findExistingResearchData(
        'https://example.com',
        mockResearchTaskWithoutOrganization,
        mockUser,
        mockResearchDataRepo
      );

      // Assert
      expect(mockResearchDataRepo.findByUrlAndUserId).toHaveBeenCalledWith('https://example.com', 'test-user-123');
      expect(mockResearchDataRepo.findByUrlAndUserIdAndOrganizationId).not.toHaveBeenCalled();
      expect(result).toEqual(mockResearchData);
    });

    it('should return null when no existing research data is found', async () => {
      // Arrange
      mockResearchDataRepo.findByUrlAndUserIdAndOrganizationId.mockResolvedValue(null);

      // Act
      const result = await findExistingResearchData(
        'https://example.com',
        mockResearchTaskWithOrganization,
        mockUser,
        mockResearchDataRepo
      );

      // Assert
      expect(result).toBeNull();
    });

    it('should handle empty organizationId as falsy', async () => {
      // Arrange
      const taskWithEmptyOrg = { ...mockResearchTaskWithOrganization, organizationId: '' };
      mockResearchDataRepo.findByUrlAndUserId.mockResolvedValue(mockResearchData);

      // Act
      const result = await findExistingResearchData(
        'https://example.com',
        taskWithEmptyOrg,
        mockUser,
        mockResearchDataRepo
      );

      // Assert
      expect(mockResearchDataRepo.findByUrlAndUserId).toHaveBeenCalledWith('https://example.com', 'test-user-123');
      expect(result).toEqual(mockResearchData);
    });
  });

  describe('findOrUpdateExistingResearchData', () => {
    beforeEach(() => {
      mockStorage.generateSignedUrl.mockResolvedValue('https://s3.example.com/new-signed-url');
    });

    it('should update existing file when research data exists', async () => {
      // Arrange
      const content = 'Updated content';
      mockResearchDataRepo.findByUrlAndUserIdAndOrganizationId.mockResolvedValue(mockResearchData);
      mockFabFilesRepo.findById.mockResolvedValue(mockFabFile);

      // Act
      const result = await findOrUpdateExistingResearchData(
        'https://example.com',
        content,
        'text/markdown',
        mockResearchTaskWithOrganization,
        mockUser,
        adapters,
        mockLogger
      );

      // Assert
      expect(result).not.toBeNull();
      expect(result!.file).toEqual(mockFabFile);
      expect(result!.researchData).toEqual(mockResearchData);
      expect(mockStorage.upload).toHaveBeenCalledWith('test/path/file.md', content, {
        ContentType: 'text/markdown',
        ContentLength: Buffer.byteLength(content, 'utf8'),
      });
      expect(mockStorage.generateSignedUrl).toHaveBeenCalledWith('test/path/file.md', 3600, 'get');
      expect(mockFabFilesRepo.update).toHaveBeenCalledWith({
        id: expect.anything(),
        updatedAt: expect.any(Date),
      });
      expect(mockLogger.info).toHaveBeenCalledWith(
        '🗃️ [RESEARCH_DATA_EXISTS] Research data already exists for https://example.com'
      );
    });

    describe('storage accounting on re-crawl', () => {
      it('records the new size and charges the owner the delta', async () => {
        const file = { ...mockFabFile, fileSize: 10 };
        mockResearchDataRepo.findByUrlAndUserIdAndOrganizationId.mockResolvedValue(mockResearchData);
        mockFabFilesRepo.findById.mockResolvedValue(file);
        mockFabFilesRepo.commitContentRewrite.mockResolvedValue({
          userId: 'test-user-123',
          fileSize: 10,
          storageChargedAt: file.storageChargedAt,
        });

        const result = await findOrUpdateExistingResearchData(
          'https://example.com',
          'x'.repeat(25),
          'text/markdown',
          mockResearchTaskWithOrganization,
          mockUser,
          adapters,
          mockLogger
        );

        expect(mockFabFilesRepo.commitContentRewrite).toHaveBeenCalledWith(
          'file-123',
          { fileSize: 25 },
          { filePath: mockFabFile.filePath }
        );
        expect(mockUsersRepo.incrementCurrentStorage).toHaveBeenCalledWith('test-user-123', 15);
        expect(result!.file.fileSize).toBe(25);
        expect(result!.storageLimitReached).toBe(false);
      });

      it('warns when the rewrite commit matches no live row', async () => {
        mockResearchDataRepo.findByUrlAndUserIdAndOrganizationId.mockResolvedValue(mockResearchData);
        mockFabFilesRepo.findById.mockResolvedValue({ ...mockFabFile, fileSize: 10 });
        mockFabFilesRepo.commitContentRewrite.mockResolvedValue(null);

        await findOrUpdateExistingResearchData(
          'https://example.com',
          'x'.repeat(25),
          'text/markdown',
          mockResearchTaskWithOrganization,
          mockUser,
          adapters,
          mockLogger
        );

        expect(mockUsersRepo.incrementCurrentStorage).not.toHaveBeenCalled();
        expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('matched no live row'));
      });

      it('keeps the previous crawl, with a warning, when the growth would exceed the quota', async () => {
        const file = { ...mockFabFile, fileSize: 10 };
        mockResearchDataRepo.findByUrlAndUserIdAndOrganizationId.mockResolvedValue(mockResearchData);
        mockFabFilesRepo.findById.mockResolvedValue(file);
        const fullUser = { ...mockUser, storageLimit: 1, currentStorageSize: 999_990 } as IUserDocument;

        const result = await findOrUpdateExistingResearchData(
          'https://example.com',
          'x'.repeat(100),
          'text/markdown',
          mockResearchTaskWithOrganization,
          fullUser,
          adapters,
          mockLogger
        );

        expect(result).toEqual({ file, researchData: mockResearchData, storageLimitReached: true });
        expect(result!.file.fileSize).toBe(10);
        expect(mockStorage.upload).not.toHaveBeenCalled();
        expect(mockFabFilesRepo.commitContentRewrite).not.toHaveBeenCalled();
        expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('Storage limit'));
        expect(mockStorage.generateSignedUrl).toHaveBeenCalledWith('test/path/file.md', expect.any(Number), 'get');
        expect(mockFabFilesRepo.update).toHaveBeenCalledWith(expect.objectContaining({ id: file.id }));
      });

      it('fails the re-crawl on a non-quota error from the gate rather than keeping the old crawl', async () => {
        const file = { ...mockFabFile, fileSize: 10 };
        mockResearchDataRepo.findByUrlAndUserIdAndOrganizationId.mockResolvedValue(mockResearchData);
        mockFabFilesRepo.findById.mockResolvedValue(file);
        // Only a storage refusal means "over quota, keep the previous crawl"; anything else must
        // surface, so the whole task fails and retries instead of silently reporting success.
        mockFabFilesRepo.findChargeState.mockRejectedValue(new BadRequestError('gate failed'));

        await expect(
          findOrUpdateExistingResearchData(
            'https://example.com',
            'x'.repeat(100),
            'text/markdown',
            mockResearchTaskWithOrganization,
            mockUser,
            adapters,
            mockLogger
          )
        ).rejects.toThrow(BadRequestError);
        expect(mockStorage.upload).not.toHaveBeenCalled();
      });
    });

    it('should handle Buffer content correctly', async () => {
      // Arrange
      const content = Buffer.from('Buffer content');
      mockResearchDataRepo.findByUrlAndUserIdAndOrganizationId.mockResolvedValue(mockResearchData);
      mockFabFilesRepo.findById.mockResolvedValue(mockFabFile);

      // Act
      const result = await findOrUpdateExistingResearchData(
        'https://example.com',
        content,
        'application/pdf',
        mockResearchTaskWithOrganization,
        mockUser,
        adapters,
        mockLogger
      );

      // Assert
      expect(result).not.toBeNull();
      expect(mockStorage.upload).toHaveBeenCalledWith('test/path/file.md', content, {
        ContentType: 'application/pdf',
        ContentLength: content.length,
      });
    });

    it('returns no file, and leaves the linked file untouched, when it belongs to another owner', async () => {
      const foreign = { ...mockFabFile, userId: 'other-member' };
      mockResearchDataRepo.findByUrlAndUserIdAndOrganizationId.mockResolvedValue(mockResearchData);
      mockFabFilesRepo.findById.mockResolvedValue(foreign);

      const result = await findOrUpdateExistingResearchData(
        'https://example.com',
        'x'.repeat(100),
        'text/markdown',
        mockResearchTaskWithOrganization,
        mockUser,
        adapters,
        mockLogger
      );

      expect(result).toEqual({ file: null, researchData: mockResearchData, storageLimitReached: false });
      expect(mockStorage.upload).not.toHaveBeenCalled();
      expect(mockStorage.generateSignedUrl).not.toHaveBeenCalled();
      expect(mockFabFilesRepo.commitContentRewrite).not.toHaveBeenCalled();
      expect(mockFabFilesRepo.update).not.toHaveBeenCalled();
      expect(mockUsersRepo.incrementCurrentStorage).not.toHaveBeenCalled();
    });

    it('should throw error when existing file is not found', async () => {
      // Arrange
      mockResearchDataRepo.findByUrlAndUserIdAndOrganizationId.mockResolvedValue(mockResearchData);
      mockFabFilesRepo.findById.mockResolvedValue(null);

      // Act & Assert
      await expect(
        findOrUpdateExistingResearchData(
          'https://example.com',
          'content',
          'text/markdown',
          mockResearchTaskWithOrganization,
          mockUser,
          adapters,
          mockLogger
        )
      ).rejects.toThrow('Existing file not found');
    });

    it('should throw error when existing file has no filePath', async () => {
      // Arrange
      const fileWithoutPath = { ...mockFabFile, filePath: null };
      mockResearchDataRepo.findByUrlAndUserIdAndOrganizationId.mockResolvedValue(mockResearchData);
      mockFabFilesRepo.findById.mockResolvedValue(fileWithoutPath);

      // Act & Assert
      await expect(
        findOrUpdateExistingResearchData(
          'https://example.com',
          'content',
          'text/markdown',
          mockResearchTaskWithOrganization,
          mockUser,
          adapters,
          mockLogger
        )
      ).rejects.toThrow('Existing file not found');
    });

    it('should return isExisting false when no research data exists', async () => {
      // Arrange
      mockResearchDataRepo.findByUrlAndUserIdAndOrganizationId.mockResolvedValue(null);

      // Act
      const result = await findOrUpdateExistingResearchData(
        'https://example.com',
        'content',
        'text/markdown',
        mockResearchTaskWithOrganization,
        mockUser,
        adapters,
        mockLogger
      );

      // Assert
      expect(result).toBeNull();
      expect(mockStorage.upload).not.toHaveBeenCalled();
    });

    it('should work without logger', async () => {
      // Arrange
      mockResearchDataRepo.findByUrlAndUserIdAndOrganizationId.mockResolvedValue(null);

      // Act
      const result = await findOrUpdateExistingResearchData(
        'https://example.com',
        'content',
        'text/markdown',
        mockResearchTaskWithOrganization,
        mockUser,
        adapters
        // No logger provided
      );

      // Assert
      expect(result).toBeNull();
      // Should not throw error when logger is undefined
    });

    it('should use user-based lookup when no organization', async () => {
      // Arrange
      mockResearchDataRepo.findByUrlAndUserId.mockResolvedValue(mockResearchData);
      mockFabFilesRepo.findById.mockResolvedValue(mockFabFile);

      // Act
      const result = await findOrUpdateExistingResearchData(
        'https://example.com',
        'content',
        'text/markdown',
        mockResearchTaskWithoutOrganization,
        mockUser,
        adapters,
        mockLogger
      );

      // Assert
      expect(mockResearchDataRepo.findByUrlAndUserId).toHaveBeenCalledWith('https://example.com', 'test-user-123');
      expect(result).not.toBeNull();
    });

    describe('upload moderation gate on re-crawl', () => {
      it('does not re-mint or persist a fileUrl for a blocked image on re-crawl', async () => {
        // Arrange
        const blockedImageFile = {
          ...mockFabFile,
          mimeType: 'image/png',
          moderationStatus: 'blocked',
        };
        mockResearchDataRepo.findByUrlAndUserIdAndOrganizationId.mockResolvedValue(mockResearchData);
        mockFabFilesRepo.findById.mockResolvedValue(blockedImageFile);

        // Act
        const result = await findOrUpdateExistingResearchData(
          'https://example.com',
          'content',
          'image/png',
          mockResearchTaskWithOrganization,
          mockUser,
          adapters,
          mockLogger
        );

        // Assert
        expect(mockStorage.generateSignedUrl).not.toHaveBeenCalled();
        expect(result!.file.fileUrl).toBeUndefined();
        expect(result!.file.fileUrlExpireAt).toBeUndefined();
        expect(mockFabFilesRepo.update).toHaveBeenCalledWith(
          { id: mockFabFile.id, updatedAt: expect.any(Date) },
          { unset: ['fileUrl', 'fileUrlExpireAt'] }
        );
      });

      it('does not re-mint or persist a fileUrl for a still-pending image on re-crawl', async () => {
        // Arrange
        const pendingImageFile = {
          ...mockFabFile,
          mimeType: 'image/jpeg',
          moderationStatus: 'pending',
        };
        mockResearchDataRepo.findByUrlAndUserIdAndOrganizationId.mockResolvedValue(mockResearchData);
        mockFabFilesRepo.findById.mockResolvedValue(pendingImageFile);

        // Act
        const result = await findOrUpdateExistingResearchData(
          'https://example.com',
          'content',
          'image/jpeg',
          mockResearchTaskWithOrganization,
          mockUser,
          adapters,
          mockLogger
        );

        // Assert
        expect(mockStorage.generateSignedUrl).not.toHaveBeenCalled();
        expect(result!.file.fileUrl).toBeUndefined();
      });

      it('still re-signs a response fileUrl for a clean image on re-crawl (unaffected)', async () => {
        // Arrange
        const cleanImageFile = {
          ...mockFabFile,
          mimeType: 'image/png',
          moderationStatus: 'clean',
        };
        mockResearchDataRepo.findByUrlAndUserIdAndOrganizationId.mockResolvedValue(mockResearchData);
        mockFabFilesRepo.findById.mockResolvedValue(cleanImageFile);

        // Act
        const result = await findOrUpdateExistingResearchData(
          'https://example.com',
          'content',
          'image/png',
          mockResearchTaskWithOrganization,
          mockUser,
          adapters,
          mockLogger
        );

        // Assert
        expect(mockStorage.generateSignedUrl).toHaveBeenCalledWith('test/path/file.md', 3600, 'get');
        expect(result!.file.fileUrl).toBe('https://s3.example.com/new-signed-url');
      });

      it('re-mints a fileUrl for a clean non-image on re-crawl (normal case)', async () => {
        // Arrange - a clean text/markdown file (the production steady state for research content).
        mockResearchDataRepo.findByUrlAndUserIdAndOrganizationId.mockResolvedValue(mockResearchData);
        mockFabFilesRepo.findById.mockResolvedValue({ ...mockFabFile, moderationStatus: 'clean' });

        // Act
        const result = await findOrUpdateExistingResearchData(
          'https://example.com',
          'content',
          'text/markdown',
          mockResearchTaskWithOrganization,
          mockUser,
          adapters,
          mockLogger
        );

        // Assert
        expect(mockStorage.generateSignedUrl).toHaveBeenCalledWith('test/path/file.md', 3600, 'get');
        expect(result!.file.fileUrl).toBe('https://s3.example.com/new-signed-url');
      });

      it('does not re-mint a fileUrl for a non-clean non-image on re-crawl (fail-closed on ALL mime types)', async () => {
        // Arrange - the serve gate keys on moderationStatus alone, for every mime type. A
        // non-image that is not yet 'clean' (e.g. still pending its objectCreated pass, or a
        // legacy row before the backfill) must be withheld too, not just images.
        mockResearchDataRepo.findByUrlAndUserIdAndOrganizationId.mockResolvedValue(mockResearchData);
        mockFabFilesRepo.findById.mockResolvedValue({ ...mockFabFile, moderationStatus: 'pending' });

        // Act
        const result = await findOrUpdateExistingResearchData(
          'https://example.com',
          'content',
          'text/markdown',
          mockResearchTaskWithOrganization,
          mockUser,
          adapters,
          mockLogger
        );

        // Assert - no URL minted, and any stale URL is cleared.
        expect(mockStorage.generateSignedUrl).not.toHaveBeenCalled();
        expect(result!.file.fileUrl).toBeUndefined();
        expect(result!.file.fileUrlExpireAt).toBeUndefined();
        expect(mockFabFilesRepo.update).toHaveBeenCalledWith(
          { id: mockFabFile.id, updatedAt: expect.any(Date) },
          { unset: ['fileUrl', 'fileUrlExpireAt'] }
        );
      });
    });
  });

  describe('hasOrganizationContext', () => {
    it('should return true when organizationId exists', () => {
      // Act
      const result = hasOrganizationContext(mockResearchTaskWithOrganization);

      // Assert
      expect(result).toBe(true);
    });

    it('should return false when organizationId is undefined', () => {
      // Act
      const result = hasOrganizationContext(mockResearchTaskWithoutOrganization);

      // Assert
      expect(result).toBe(false);
    });

    it('should return false when organizationId is empty string', () => {
      // Arrange
      const taskWithEmptyOrg = { ...mockResearchTaskWithOrganization, organizationId: '' };

      // Act
      const result = hasOrganizationContext(taskWithEmptyOrg);

      // Assert
      expect(result).toBe(false);
    });

    it('should return false when organizationId is null', () => {
      // Arrange
      const taskWithNullOrg = { ...mockResearchTaskWithOrganization, organizationId: null };

      // Act
      const result = hasOrganizationContext(taskWithNullOrg as any);

      // Assert
      expect(result).toBe(false);
    });
  });

  describe('getResearchDataScope', () => {
    it('should return organization scope when organizationId exists', () => {
      // Act
      const result = getResearchDataScope(mockResearchTaskWithOrganization, mockUser);

      // Assert
      expect(result).toEqual({
        scope: 'organization',
        id: 'org-123',
      });
    });

    it('should return user scope when organizationId does not exist', () => {
      // Act
      const result = getResearchDataScope(mockResearchTaskWithoutOrganization, mockUser);

      // Assert
      expect(result).toEqual({
        scope: 'user',
        id: 'test-user-123',
      });
    });

    it('should return user scope when organizationId is empty string', () => {
      // Arrange
      const taskWithEmptyOrg = { ...mockResearchTaskWithOrganization, organizationId: '' };

      // Act
      const result = getResearchDataScope(taskWithEmptyOrg, mockUser);

      // Assert
      expect(result).toEqual({
        scope: 'user',
        id: 'test-user-123',
      });
    });

    it('should return user scope when organizationId is null', () => {
      // Arrange
      const taskWithNullOrg = { ...mockResearchTaskWithOrganization, organizationId: null };

      // Act
      const result = getResearchDataScope(taskWithNullOrg as any, mockUser);

      // Assert
      expect(result).toEqual({
        scope: 'user',
        id: 'test-user-123',
      });
    });
  });

  describe('integration scenarios', () => {
    it('should handle complex organization-first workflow', async () => {
      // Arrange
      const url = 'https://complex-example.com';
      const content = 'Complex content';
      mockResearchDataRepo.findByUrlAndUserIdAndOrganizationId.mockResolvedValue(mockResearchData);
      mockFabFilesRepo.findById.mockResolvedValue(mockFabFile);

      // Act
      const scope = getResearchDataScope(mockResearchTaskWithOrganization, mockUser);
      const hasOrgContext = hasOrganizationContext(mockResearchTaskWithOrganization);
      const existingData = await findExistingResearchData(
        url,
        mockResearchTaskWithOrganization,
        mockUser,
        mockResearchDataRepo
      );
      const updateResult = await findOrUpdateExistingResearchData(
        url,
        content,
        'text/markdown',
        mockResearchTaskWithOrganization,
        mockUser,
        adapters,
        mockLogger
      );

      // Assert
      expect(scope.scope).toBe('organization');
      expect(hasOrgContext).toBe(true);
      expect(existingData).toEqual(mockResearchData);
      expect(updateResult).not.toBeNull();
      expect(mockResearchDataRepo.findByUrlAndUserIdAndOrganizationId).toHaveBeenCalledWith(
        url,
        'test-user-123',
        'org-123'
      );
    });

    it('should handle user-fallback workflow', async () => {
      // Arrange
      const url = 'https://user-example.com';
      mockResearchDataRepo.findByUrlAndUserId.mockResolvedValue(null);

      // Act
      const scope = getResearchDataScope(mockResearchTaskWithoutOrganization, mockUser);
      const hasOrgContext = hasOrganizationContext(mockResearchTaskWithoutOrganization);
      const existingData = await findExistingResearchData(
        url,
        mockResearchTaskWithoutOrganization,
        mockUser,
        mockResearchDataRepo
      );
      const updateResult = await findOrUpdateExistingResearchData(
        url,
        'content',
        'text/markdown',
        mockResearchTaskWithoutOrganization,
        mockUser,
        adapters,
        mockLogger
      );

      // Assert
      expect(scope.scope).toBe('user');
      expect(hasOrgContext).toBe(false);
      expect(existingData).toBeNull();
      expect(updateResult).toBeNull();
      expect(mockResearchDataRepo.findByUrlAndUserId).toHaveBeenCalledWith(url, 'test-user-123');
    });
  });

  describe('edge cases', () => {
    it('should handle special characters in URL', async () => {
      // Arrange
      const specialUrl = 'https://example.com/path?query=value&special=characters%20encoded';
      mockResearchDataRepo.findByUrlAndUserIdAndOrganizationId.mockResolvedValue(null);

      // Act
      const result = await findExistingResearchData(
        specialUrl,
        mockResearchTaskWithOrganization,
        mockUser,
        mockResearchDataRepo
      );

      // Assert
      expect(mockResearchDataRepo.findByUrlAndUserIdAndOrganizationId).toHaveBeenCalledWith(
        specialUrl,
        'test-user-123',
        'org-123'
      );
      expect(result).toBeNull();
    });

    it('should handle very large content', async () => {
      // Arrange
      const largeContent = 'x'.repeat(10000); // 10KB content
      mockResearchDataRepo.findByUrlAndUserIdAndOrganizationId.mockResolvedValue(mockResearchData);
      mockFabFilesRepo.findById.mockResolvedValue(mockFabFile);

      // Act
      const result = await findOrUpdateExistingResearchData(
        'https://example.com',
        largeContent,
        'text/plain',
        mockResearchTaskWithOrganization,
        mockUser,
        adapters,
        mockLogger
      );

      // Assert
      expect(result).not.toBeNull();
      expect(mockStorage.upload).toHaveBeenCalledWith('test/path/file.md', largeContent, {
        ContentType: 'text/plain',
        ContentLength: 10000,
      });
    });

    it('should handle storage upload failure', async () => {
      // Arrange
      mockResearchDataRepo.findByUrlAndUserIdAndOrganizationId.mockResolvedValue(mockResearchData);
      mockFabFilesRepo.findById.mockResolvedValue(mockFabFile);
      mockStorage.upload.mockRejectedValue(new Error('Storage upload failed'));

      // Act & Assert
      await expect(
        findOrUpdateExistingResearchData(
          'https://example.com',
          'content',
          'text/markdown',
          mockResearchTaskWithOrganization,
          mockUser,
          adapters,
          mockLogger
        )
      ).rejects.toThrow('Storage upload failed');
    });
  });
});

describe('createSendStatusUpdate', () => {
  let mockResearchTask: any;
  let mockQueueRunner: any;
  let mockSendToClient: Mock;
  let mockLogger: { info: Mock; error: Mock };

  beforeEach(() => {
    mockResearchTask = {
      id: 'task-123',
      title: 'Test Task',
      status: 'processing',
    };

    mockQueueRunner = {
      add: vi.fn(),
    };

    mockSendToClient = vi.fn();

    mockLogger = {
      info: vi.fn(),
      error: vi.fn(),
    };

    vi.clearAllMocks();
  });

  it('should create a function that sends status updates with default progress config', async () => {
    // Arrange
    const sendStatusUpdate = createSendStatusUpdate(mockResearchTask, mockQueueRunner, mockSendToClient, mockLogger);

    // Act
    await sendStatusUpdate('Test status message', 5);

    // Assert
    expect(mockQueueRunner.add).toHaveBeenCalledTimes(1);

    // Execute the queued function to test its behavior
    const queuedFunction = mockQueueRunner.add.mock.calls[0][0];
    await queuedFunction();

    expect(mockLogger.info).toHaveBeenCalledWith(`📡 [RESEARCH_TASK_task-123] Status: Test status message (5%)`);
    expect(mockSendToClient).toHaveBeenCalledWith(mockResearchTask, {
      status: 'processing',
      currentStep: 'Test status message',
      progress: 5,
    });
  });

  it('should respect custom progress configuration', async () => {
    // Arrange
    const currentProgressTracker = { value: 0 };
    const progressConfig = {
      baseProgress: 50,
      maxProgress: 80,
      currentProgress: currentProgressTracker,
    };

    const sendStatusUpdate = createSendStatusUpdate(
      mockResearchTask,
      mockQueueRunner,
      mockSendToClient,
      mockLogger,
      progressConfig
    );

    // Act
    await sendStatusUpdate('Test status', 20);

    // Assert
    expect(currentProgressTracker.value).toBe(20);
    expect(mockQueueRunner.add).toHaveBeenCalledTimes(1);

    // Execute the queued function
    const queuedFunction = mockQueueRunner.add.mock.calls[0][0];
    await queuedFunction();

    expect(mockLogger.info).toHaveBeenCalledWith(`📡 [RESEARCH_TASK_task-123] Status: Test status (70%)`);
    expect(mockSendToClient).toHaveBeenCalledWith(mockResearchTask, {
      status: 'processing',
      currentStep: 'Test status',
      progress: 70,
    });
  });

  it('should cap progress at maxProgress', async () => {
    // Arrange
    const currentProgressTracker = { value: 0 };
    const progressConfig = {
      baseProgress: 90,
      maxProgress: 100,
      currentProgress: currentProgressTracker,
    };

    const sendStatusUpdate = createSendStatusUpdate(
      mockResearchTask,
      mockQueueRunner,
      mockSendToClient,
      mockLogger,
      progressConfig
    );

    // Act - Large increment that would exceed maxProgress
    await sendStatusUpdate('Test status', 50);

    // Assert
    expect(currentProgressTracker.value).toBe(50);
    expect(mockQueueRunner.add).toHaveBeenCalledTimes(1);

    const queuedFunction = mockQueueRunner.add.mock.calls[0][0];
    await queuedFunction();

    expect(mockLogger.info).toHaveBeenCalledWith(`📡 [RESEARCH_TASK_task-123] Status: Test status (100%)`);
    expect(mockSendToClient).toHaveBeenCalledWith(mockResearchTask, {
      status: 'processing',
      currentStep: 'Test status',
      progress: 100,
    });
  });

  it('should handle undefined sendToClient gracefully', async () => {
    // Arrange
    const sendStatusUpdate = createSendStatusUpdate(
      mockResearchTask,
      mockQueueRunner,
      undefined, // No sendToClient function
      mockLogger
    );

    // Act
    await sendStatusUpdate('Test without client');

    // Assert
    const queuedFunction = mockQueueRunner.add.mock.calls[0][0];
    await queuedFunction();

    expect(mockLogger.info).toHaveBeenCalledWith(
      `⚠️ [NO_STATUS_SENDER] StatusSender adapter not available for task task-123`
    );
    expect(mockSendToClient).not.toHaveBeenCalled();
  });

  it('should work without logger', async () => {
    // Arrange
    const sendStatusUpdate = createSendStatusUpdate(
      mockResearchTask,
      mockQueueRunner,
      mockSendToClient
      // No logger provided
    );

    // Act & Assert - Should not throw
    await sendStatusUpdate('Test without logger');

    const queuedFunction = mockQueueRunner.add.mock.calls[0][0];
    await queuedFunction();

    expect(mockSendToClient).toHaveBeenCalledWith(mockResearchTask, {
      status: 'processing',
      currentStep: 'Test without logger',
      progress: 10,
    });
  });

  it('should handle sendToClient errors gracefully', async () => {
    // Arrange
    const error = new Error('WebSocket connection failed');
    mockSendToClient.mockRejectedValue(error);

    const sendStatusUpdate = createSendStatusUpdate(mockResearchTask, mockQueueRunner, mockSendToClient, mockLogger);

    // Act
    await sendStatusUpdate('Test error handling');

    // Assert
    const queuedFunction = mockQueueRunner.add.mock.calls[0][0];
    await queuedFunction();

    expect(mockLogger.error).toHaveBeenCalledWith(
      `❌ [WEBSOCKET_ERROR] Failed to send status update for task task-123: WebSocket connection failed`
    );
  });

  it('should accumulate progress over multiple calls', async () => {
    // Arrange
    const currentProgressTracker = { value: 0 };
    const progressConfig = {
      baseProgress: 0,
      maxProgress: 100,
      currentProgress: currentProgressTracker,
    };

    const sendStatusUpdate = createSendStatusUpdate(
      mockResearchTask,
      mockQueueRunner,
      mockSendToClient,
      mockLogger,
      progressConfig
    );

    // Act - Multiple calls
    await sendStatusUpdate('First update', 10);
    await sendStatusUpdate('Second update', 15);
    await sendStatusUpdate('Third update', 20);

    // Assert
    expect(currentProgressTracker.value).toBe(45); // 10 + 15 + 20
    expect(mockQueueRunner.add).toHaveBeenCalledTimes(3);

    // Check the last call
    const lastQueuedFunction = mockQueueRunner.add.mock.calls[2][0];
    await lastQueuedFunction();

    // Verify that the status message includes the accumulated progress
    expect(mockLogger.info).toHaveBeenCalledWith(`📡 [RESEARCH_TASK_task-123] Status: Third update (45%)`);
  });

  it('should use default progress increment when none provided', async () => {
    // Arrange
    const sendStatusUpdate = createSendStatusUpdate(mockResearchTask, mockQueueRunner, mockSendToClient, mockLogger);

    // Act - No progress increment provided
    await sendStatusUpdate('Default increment test');

    // Assert
    const queuedFunction = mockQueueRunner.add.mock.calls[0][0];
    await queuedFunction();

    expect(mockLogger.info).toHaveBeenCalledWith(`📡 [RESEARCH_TASK_task-123] Status: Default increment test (10%)`);
  });

  it('should handle zero progress increment', async () => {
    // Arrange
    const currentProgressTracker = { value: 5 };
    const progressConfig = {
      baseProgress: 20,
      maxProgress: 100,
      currentProgress: currentProgressTracker,
    };

    const sendStatusUpdate = createSendStatusUpdate(
      mockResearchTask,
      mockQueueRunner,
      mockSendToClient,
      mockLogger,
      progressConfig
    );

    // Act
    await sendStatusUpdate('Zero increment', 0);

    // Assert
    expect(currentProgressTracker.value).toBe(5); // No change

    const queuedFunction = mockQueueRunner.add.mock.calls[0][0];
    await queuedFunction();

    expect(mockLogger.info).toHaveBeenCalledWith(`📡 [RESEARCH_TASK_task-123] Status: Zero increment (25%)`);
  });

  it('should handle negative progress increment', async () => {
    // Arrange
    const currentProgressTracker = { value: 20 };
    const progressConfig = {
      baseProgress: 10,
      maxProgress: 100,
      currentProgress: currentProgressTracker,
    };

    const sendStatusUpdate = createSendStatusUpdate(
      mockResearchTask,
      mockQueueRunner,
      mockSendToClient,
      mockLogger,
      progressConfig
    );

    // Act
    await sendStatusUpdate('Negative increment', -5);

    // Assert
    expect(currentProgressTracker.value).toBe(15); // 20 - 5

    const queuedFunction = mockQueueRunner.add.mock.calls[0][0];
    await queuedFunction();

    expect(mockLogger.info).toHaveBeenCalledWith(`📡 [RESEARCH_TASK_task-123] Status: Negative increment (25%)`);
  });

  it('should log websocket attempts and successes', async () => {
    // Arrange
    const sendStatusUpdate = createSendStatusUpdate(mockResearchTask, mockQueueRunner, mockSendToClient, mockLogger);

    // Act
    await sendStatusUpdate('Websocket logging test');

    // Assert
    const queuedFunction = mockQueueRunner.add.mock.calls[0][0];
    await queuedFunction();

    expect(mockLogger.info).toHaveBeenNthCalledWith(
      1,
      `📡 [RESEARCH_TASK_task-123] Status: Websocket logging test (10%)`
    );
    expect(mockLogger.info).toHaveBeenNthCalledWith(
      2,
      `📤 [WEBSOCKET_ATTEMPT] Sending status update: Websocket logging test`
    );
    expect(mockLogger.info).toHaveBeenNthCalledWith(
      3,
      `📡 [WEBSOCKET_SENT] TaskId: task-123, Status: Websocket logging test, Progress: 10%`
    );
  });

  it('should handle different research task structures', async () => {
    // Arrange
    const differentTask = {
      id: 'different-task-456',
      title: 'Different Task',
      userId: 'user-123',
    } as any; // Type assertion for test purposes

    const sendStatusUpdate = createSendStatusUpdate(differentTask, mockQueueRunner, mockSendToClient, mockLogger);

    // Act
    await sendStatusUpdate('Different task test');

    // Assert
    const queuedFunction = mockQueueRunner.add.mock.calls[0][0];
    await queuedFunction();

    expect(mockLogger.info).toHaveBeenCalledWith(
      `📡 [RESEARCH_TASK_different-task-456] Status: Different task test (10%)`
    );
    expect(mockSendToClient).toHaveBeenCalledWith(differentTask, {
      status: 'processing',
      currentStep: 'Different task test',
      progress: 10,
    });
  });
});

/**
 * The third of the three call sites that resolve a research task's auto-generated tag - the other
 * two are in process.ts. All three delegate to tagService/createFileTag, which folds case: pinning
 * that here is what stops one site drifting back to an exact-name pre-check, which would mint a
 * second document for a name the user already holds in another casing.
 */
describe('prepareTagsForResearchTask', () => {
  const user = { id: 'user-1' } as IUserDocument;
  const autoGeneratedTag = { name: 'Research: Q3', icon: 'tag', color: '#FF5733' };
  const fileTags = { findByIdAndUserId: vi.fn() };
  const adapters = { db: { fileTags } } as unknown as Parameters<typeof prepareTagsForResearchTask>[1];

  const task = (overrides: Partial<IResearchTaskScrape>) =>
    ({ id: 'task-1', userId: user.id, ...overrides }) as IResearchTaskScrape;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('delegates an auto-generated tag to createFileTag rather than pre-checking the exact name', async () => {
    const held = { id: 'held-1', name: 'research: q3' };
    (tagService.createFileTag as Mock).mockResolvedValue(held);

    const tags = await prepareTagsForResearchTask({ user, researchTask: task({ autoGeneratedTag }) }, adapters);

    expect(tagService.createFileTag).toHaveBeenCalledWith(user.id, autoGeneratedTag, adapters);
    expect(tags).toEqual([held]);
    expect(fileTags.findByIdAndUserId).not.toHaveBeenCalled();
  });

  it('applies an explicitly chosen tag by id without touching createFileTag', async () => {
    const chosen = { id: 'tag-9', name: 'invoices' };
    fileTags.findByIdAndUserId.mockResolvedValue(chosen);

    const tags = await prepareTagsForResearchTask(
      { user, researchTask: task({ fileTagId: 'tag-9', autoGeneratedTag }) },
      adapters
    );

    expect(tags).toEqual([chosen]);
    expect(tagService.createFileTag).not.toHaveBeenCalled();
  });

  it('applies nothing when the task names no tag', async () => {
    expect(await prepareTagsForResearchTask({ user, researchTask: task({}) }, adapters)).toEqual([]);
    expect(tagService.createFileTag).not.toHaveBeenCalled();
  });
});
