import {
  IBaseRepository,
  IProjectDocument,
  IProjectRepository,
  IShareableStaticMethods,
  IFabFileRepository,
  IFabFileDocument,
  ISessionRepository,
  ISessionDocument,
  IUserRepository,
  IUserDocument,
  IOrganizationRepository,
  IOrganizationDocument,
  ICreditTransactionRepository,
  ICreditTransactionDocument,
  IAuthSessionRepository,
  IRealtimeConnectionRepository,
  IAuthSessionDocument,
  ISessionAgentConfigRepository,
  ISessionAgentConfigDocument,
} from '@bike4mind/common';
import {
  IResearchTask,
  ResearchTaskStatus,
  ResearchTaskType,
  ResearchTaskExecutionType,
  IResearchAgent,
} from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';
import { expect, Mock, MockedFunction, MockedObject, vi } from 'vitest';

export const createMockRepository = <T>(): IBaseRepository<T> => ({
  findById: vi.fn(),
  findOne: vi.fn(),
  find: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  updateGuarded: vi.fn(),
  delete: vi.fn(),
  updateMany: vi.fn(),
  count: vi.fn(),
});

export const createMockShareableRepository = <T>(): IShareableStaticMethods<T> => ({
  findAllAccessible: vi.fn(),
  findAllShared: vi.fn(),
  findAccessibleById: vi.fn(),
  findAllAccessibleByIds: vi.fn(),
  findUpdateAccessById: vi.fn(),
  findAllUpdateAccessByIds: vi.fn(),
  findShareAccessById: vi.fn(),
  updateUserShares: vi.fn(),
});

export const createMockProjectRepository = (): IProjectRepository => ({
  ...createMockRepository<IProjectDocument>(),
  shareable: createMockShareableRepository<IProjectDocument>(),
  setOwnedGroupReadAccess: vi.fn(),
  // Echoes the patch so a test that does not care about the write-time re-check sees a success.
  updateWithUpdateAccess: vi.fn(async (_user, data) => data as IProjectDocument),
  findByIdAndUserId: vi.fn(),
  searchAccessible: vi.fn(),
  listAccessibleAfterId: vi.fn(),
  findAccessibleReferencing: vi.fn().mockResolvedValue([]),
  findParticipatingReferencing: vi.fn().mockResolvedValue([]),
  removeSession: vi.fn(),
  pullFileReferences: vi.fn(),
  pullSessionReferences: vi.fn(),
  findAllBySessionId: vi.fn().mockResolvedValue([]),
});

export const createMockSessionAgentConfigRepository = (): ISessionAgentConfigRepository => ({
  ...createMockRepository<ISessionAgentConfigDocument>(),
  findBySessionAndAgent: vi.fn(),
  updateBySessionAndAgent: vi.fn(),
  findBySessionId: vi.fn(),
  findAllWithProactiveMessagingEnabled: vi.fn(),
  updateLastProactiveMessageAt: vi.fn(),
  pauseProactiveMessaging: vi.fn(),
  pauseForDepartedOwner: vi.fn().mockResolvedValue(0),
  deleteBySessionId: vi.fn(),
  deleteBySessionAndAgent: vi.fn(),
});

export const createMockFabFileRepository = (): IFabFileRepository => ({
  ...createMockRepository<IFabFileDocument>(),
  shareable: createMockShareableRepository<IFabFileDocument>(),
  getAccessibleFiles: vi.fn(),
  setLakeSupersession: vi.fn(),
  clearLakeSupersession: vi.fn(),
  // Default true ("I still own my claim") rather than the vi.fn() default of undefined/falsy,
  // which would otherwise silently read as "claim lost" for any test that reaches this guard
  // through the shared mock without overriding it.
  confirmChunkClaim: vi.fn().mockResolvedValue(true),
  findByIdAndUserId: vi.fn(),
  findAllInIds: vi.fn(),
  findAccessibleInIds: vi.fn(),
  findMetadataByIds: vi.fn(),
  findMetadataBySessionId: vi.fn(),
  deleteManyInIds: vi.fn(),
  softDeleteByIdsForUserBatch: vi.fn(),
  findAllByIds: vi.fn(),
  findSharingGrantFilesBySession: vi.fn().mockResolvedValue([]),
  findPageByIds: vi.fn(),
  findLakeMemberPage: vi.fn(),
  findExistingIdsByIds: vi.fn(),
  findExistingIdsIncludingDeletedByIds: vi.fn(),
  findCitableFieldsByIds: vi.fn(),
  findCitableFieldsWithTagsByIds: vi.fn(),
  findByBatchId: vi.fn(),
  findToolGeneratedBySessionId: vi.fn(),
  claimIndexNotification: vi.fn(),
  search: vi.fn(),
  executeSearch: vi.fn(),
  countByUserIdAndTag: vi.fn(),
  countFilesByTagForUser: vi.fn(),
  countDataLakeTagsByPrefix: vi.fn(),
  countDataLakeUniqueFilesByPrefix: vi.fn(),
  countUniqueFilesByNamespaceForUser: vi.fn(),
  claimTagRewriteByUserId: vi.fn().mockResolvedValue(null),
  removeTagByUserId: vi.fn(),
  updateTagsByUserId: vi.fn(),
  dedupeTagByUserId: vi.fn(),
  pullTagsByFabFileId: vi.fn(),
  setOwnerOrganizationIfUnchanged: vi.fn(),
  pushTagsByFabFileId: vi.fn(),
  pushTagReturningPriorState: vi.fn().mockResolvedValue(null),
  bulkUpdateTags: vi.fn(),
  findByContentHashes: vi.fn(),
  findByContentHashesInDataLake: vi.fn(),
  findByServerTextHashesInDataLake: vi.fn(),
  isLiveDataLakeMember: vi.fn(),
  findByDriveFileIdsInDataLake: vi.fn(),
  findByDriveConnectionIdInDataLake: vi.fn(),
  countByDriveConnectionIdInDataLake: vi.fn(),
  findLiveNonMembersByDriveConnectionId: vi.fn(),
  findByGitHubConnectionIdInDataLake: vi.fn(),
  countByGitHubConnectionIdInDataLake: vi.fn(),
  findDriveFileIdsByBatchId: vi.fn(),
  markUploaded: vi.fn(),
  markFailedIfNotAlready: vi.fn(),
  recordVectorizeFailure: vi.fn(),
  claimVectorizeRetry: vi.fn(),
  restoreVectorizeRetry: vi.fn(),
  countVectorRepairGroups: vi.fn(),
  findVectorRepairRetryCandidates: vi.fn(),
  countGaveUpVectorRepairs: vi.fn(),
  supersedeFailureError: vi.fn(),
  advanceVectorizeProgress: vi.fn(),
  setChunkPolicyConflict: vi.fn(),
  computeDataLakeStats: vi.fn(),
  countDataLakeTopicTags: vi.fn().mockResolvedValue([]),
  summarizeDataLakeIndexingHealth: vi.fn().mockResolvedValue({
    chunkedFiles: 0,
    fullyVectorizedFiles: 0,
    failedFiles: 0,
    inFlightFiles: 0,
    unmeasuredFiles: 0,
    retrievalOnlyFiles: 0,
    totalChunks: 0,
    totalEmbeddedChunks: 0,
  }),
  findDataLakeHealthMembers: vi.fn(),
  findDataLakeMembershipMembers: vi.fn().mockResolvedValue([]),
  findLakeMemberSiblingsByFileName: vi.fn().mockResolvedValue([]),
  findLakeConvergenceMembers: vi.fn(),
  findLakeMemoryExtractionMembers: vi.fn(),
  findFileIdsMissingChunkedCharCount: vi.fn(),
  setChunkedCharCount: vi.fn(),
  findFileIdsMissingChunkRollups: vi.fn(),
  setChunkRollups: vi.fn(),
  findFileIdsWithPositiveVectorizedCount: vi.fn(),
  findChunkedFilesByScope: vi.fn(),
  findFilesOutsideEmbeddingSpaceByScope: vi.fn(),
  hasVectorizedFileInEmbeddingSpace: vi.fn(),
  findConvergencePausedFilesByScope: vi.fn(),
  resetChunkStateByIds: vi.fn(),
  markConvergencePaused: vi.fn(),
  countFailedFilesByScope: vi.fn(),
  countRebuildingFilesByScope: vi.fn(),
  countDataLakeFilesByMembership: vi.fn(),
  countDataLakeFilesByMembershipArm: vi.fn(),
  countDistinctDataLakeFilesByMembership: vi.fn(),
  archiveByDataLakeTag: vi.fn(),
  unarchiveByDataLakeTag: vi.fn(),
  findArchivedByDataLakeTag: vi.fn(),
  hasArchivedMemberExclusiveToDataLakeTag: vi.fn(),
  findDeletedByDataLakeTag: vi.fn(),
  undeleteByDataLakeTag: vi.fn(),
  softDeleteByDataLakeTag: vi.fn(),
  hardDeleteByDataLakeTag: vi.fn(),
  hardDeleteByIds: vi.fn(),
  hardDeleteOneById: vi.fn(),
  findIdsByDataLakeTag: vi.fn(),
  findTeardownIdsByDataLakeTag: vi.fn(),
  findLiveMembersByDataLakeTag: vi.fn(),
  findLiveDataLakeMembersNotOwnedBy: vi.fn(),
  stampDataLakeTagOnPrefixOnlyMembers: vi.fn(),
  findByUserId: vi.fn(),
  listOwnedBeforeId: vi.fn(),
  sumFileSizeByUserId: vi.fn(),
  sumFileSizeByOrganizationId: vi.fn(),
  summarizeChargedStorageByUserId: vi.fn(),
  summarizeChargedStorageByOrganizationId: vi.fn(),
  commitContentRewrite: vi.fn(),
  findChargeState: vi.fn(),
});

export const createMockUser = (overrides = {}) => ({
  _id: 'test-user-id',
  email: 'test@example.com',
  name: 'Test User',
  ...overrides,
});

export const createMockAdapters = (overrides = {}) => ({
  db: {
    someRepo: createMockRepository(),
    ...overrides,
  },
});

export const createMockSessionRepository = (): MockedObject<ISessionRepository> =>
  vi.mocked({
    ...createMockRepository<ISessionDocument>(),
    shareable: createMockShareableRepository<ISessionDocument>(),
    updateWithUpdateAccess: vi.fn(),
    addKnowledgeIdsWithUpdateAccess: vi.fn(),
    removeKnowledgeIdsWithUpdateAccess: vi.fn(),
    upsertByOpenaiConversationId: vi.fn() as MockedFunction<ISessionRepository['upsertByOpenaiConversationId']>,
    upsertByClaudeConversationId: vi.fn() as MockedFunction<ISessionRepository['upsertByClaudeConversationId']>,
    search: vi.fn(),
    findByIdAndUserId: vi.fn(),
    incrementImageCount: vi.fn(),
    findAllWithKnowledgeId: vi.fn(),
    pullKnowledgeIds: vi.fn(),
    pullKnowledgeIdsFromSession: vi.fn(),
    pullKnowledgeIdsForUsers: vi.fn(),
    searchByUserId: vi.fn(),
    listByUserId: vi.fn(),
    listChangesByUserId: vi.fn(),
    findRecentlyUpdatedByUserId: vi.fn(),
    findAllByIds: vi.fn(),
    findLatestTemporaryByUserAndSurface: vi.fn(),
    findExpiredTemporarySessionIds: vi.fn(),
    findPageByIds: vi.fn(),
    findSessionIdsByUserId: vi.fn(),
    attachAgent: vi.fn(),
    // Returns a promise so the caller's `.catch(...)` on the auto-add write works in every test.
    addAutoAddedTools: vi.fn().mockResolvedValue(undefined),
    detachAgent: vi.fn(),
    getAttachedAgents: vi.fn(),
    addArtifact: vi.fn(),
    removeArtifact: vi.fn(),
    getAttachedArtifacts: vi.fn(),
    ensureMessageCount: vi.fn(),
    populateMessageCounts: vi.fn(),
    countByUserId: vi.fn(),
    countActiveVoiceSessionsByUserId: vi.fn(),
    addVoiceBilledCredits: vi.fn(),
    findStaleVoiceHolds: vi.fn(),
    claimVoiceHold: vi.fn(),
    openVoiceHold: vi.fn(),
    recordVoiceActivity: vi.fn(),
    countOpenVoiceHolds: vi.fn(),
    findOpenAgentVoiceHoldsByUserId: vi.fn(),
  });

export const createMockAuthSessionRepository = (): MockedObject<IAuthSessionRepository> =>
  vi.mocked({
    ...createMockRepository<IAuthSessionDocument>(),
    findBySid: vi.fn(),
    findActiveByUserId: vi.fn(),
    rotateHash: vi.fn(),
    recoverRotateHash: vi.fn(),
    registerReplayUse: vi.fn(),
    markStepUp: vi.fn(),
    setStepUpEmailChallenge: vi.fn(),
    findStepUpEmailChallenge: vi.fn(),
    recordStepUpEmailChallengeFailure: vi.fn(),
    recordStepUpPasswordFailure: vi.fn(),
    consumeStepUpEmailChallenge: vi.fn(),
    revokeBySid: vi.fn(),
    revokeAllByUserId: vi.fn(),
  });

export const createMockRealtimeConnectionRepository = (): MockedObject<IRealtimeConnectionRepository> =>
  vi.mocked({
    endConnections: vi.fn().mockResolvedValue({ connectionIds: [] }),
  });

export const createMockUserRepository = (): MockedObject<IUserRepository> =>
  vi.mocked({
    ...createMockRepository<IUserDocument>(),
    findByEmail: vi.fn(),
    existsOtherUserWithEmail: vi.fn().mockResolvedValue(false),
    existsOtherUserWithUsername: vi.fn().mockResolvedValue(false),
    existsVerifiedUserOnEmailDomain: vi.fn().mockResolvedValue(false),
    setRiskScore: vi.fn(),
    findRiskScoringCandidateIds: vi.fn().mockResolvedValue([]),
    countSignupsOnEmailHost: vi.fn().mockResolvedValue({ total: 0, banned: 0 }),
    findPendingRiskReviews: vi.fn().mockResolvedValue([]),
    findPendingRiskReviewIds: vi.fn().mockResolvedValue([]),
    markRiskReviewAutoChecked: vi.fn(),
    reopenRiskAutoApproval: vi.fn().mockResolvedValue(false),
    findRiskAutoApprovals: vi.fn().mockResolvedValue([]),
    autoApproveRiskReview: vi.fn().mockResolvedValue(false),
    recordPaymentRiskEvent: vi.fn().mockResolvedValue(undefined),
    countPendingRiskReviews: vi.fn().mockResolvedValue(0),
    setRiskReviewState: vi.fn(),
    clearRiskReviewCause: vi.fn(),
    claimRiskEvidenceRefresh: vi.fn().mockResolvedValue(true),
    releaseRiskEvidenceRefresh: vi.fn(),
    setRiskEvidenceSummary: vi.fn().mockResolvedValue(true),
    recordRiskEvidenceFailure: vi.fn(),
    riskEvidenceCoverage: vi.fn(),
    removeGroupsFromAllUsers: vi.fn(),
    clearOrganizationPointer: vi.fn(),
    savePayerChoice: vi.fn(),
    fillPayerOnJoin: vi.fn().mockResolvedValue(false),
    clearPayerForOrganization: vi.fn(),
    resetPayer: vi.fn(),
    retireOrgServiceAccount: vi.fn(),
    addGroupToUser: vi.fn(),
    addTagsToUser: vi.fn(),
    removeGroupFromUser: vi.fn(),
    recordReferrals: vi.fn(),
    reserveReferrals: vi.fn(),
    settleReferrals: vi.fn(),
    removeGroupsFromUser: vi.fn(),
    findUserIdsByGroupIds: vi.fn(),
    findByIds: vi.fn(),
    findAdminTargetsByIds: vi.fn(),
    findActiveEmailsByIds: vi.fn(),
    findActiveAdminEmails: vi.fn(),
    findDigestRecipientsByIds: vi.fn(),
    findByUsernameOrEmail: vi.fn(),
    findByIdWithPassword: vi.fn(),
    findByEmailVerificationToken: vi.fn(),
    findByPendingEmailToken: vi.fn(),
    findAllByEmailsOrUsernames: vi.fn(),
    searchCollections: vi.fn(),
    findByStripeCustomerId: vi.fn(),
    incrementCredits: vi.fn(),
    decrementCreditsFloored: vi.fn(),
    incrementCreditsCapped: vi.fn(),
    ownedAgentCredits: vi.fn().mockResolvedValue(0),
    incrementCurrentStorage: vi.fn(),
    setCurrentStorageIfUnchanged: vi.fn(),
    setPlanStorageLimit: vi.fn(),
    clearPlanStorageLimit: vi.fn(),
    findCurrentStorageSize: vi.fn(),
    listUserIdsAfter: vi.fn(),
    incrementTokenVersion: vi.fn(),
    findBySlackUserId: vi.fn(),
    findByIdWithNotionToken: vi.fn(),
    findByIdWithMfaSecrets: vi.fn(),
    atomicRecordMfaFailedAttempt: vi.fn(),
    atomicReserveMfaAttempt: vi.fn(),
    atomicClaimTotpStep: vi.fn(),
    atomicConsumeBackupCode: vi.fn(),
    claimFreeCreditGrant: vi.fn().mockResolvedValue(true),
    markInviteBonusPaid: vi.fn().mockResolvedValue(true),
    restoreReleasedGrantState: vi.fn().mockResolvedValue(true),
    atomicEnableMfa: vi.fn(),
    atomicEnablePasskeyMfa: vi.fn(),
    findOrCreateByEmail: vi.fn(),
    recordModerationHit: vi.fn(),
    findModerationReviewQueue: vi.fn(),
    countModerationReviewQueue: vi.fn(),
    pullSystemFilesForUsers: vi.fn(),
    setModerationStatus: vi.fn(),
    recordModerationAppeal: vi.fn(),
  });

export const createMockOrganizationRepository = (): MockedObject<IOrganizationRepository> =>
  vi.mocked({
    ...createMockRepository<IOrganizationDocument>(),
    shareable: createMockShareableRepository<IOrganizationDocument>(),
    search: vi.fn(),
    findByStripeCustomerId: vi.fn(),
    findSeatsByStripeCustomerIds: vi.fn(),
    setPlanStorageLimit: vi.fn(),
    setStorageLimitOverride: vi.fn(),
    incrementCurrentStorage: vi.fn(),
    setCurrentStorageIfUnchanged: vi.fn(),
    findCurrentStorageSize: vi.fn(),
    listOrganizationIdsAfter: vi.fn(),
    addMemberRaisingSeats: vi.fn(),
    addMemberIfUnderCeiling: vi.fn(),
    findIdsAdministeredBy: vi.fn(),
    findIdsWithAdminRights: vi.fn(),
    incrementCredits: vi.fn(),
    decrementCreditsFloored: vi.fn(),
    incrementCreditsCapped: vi.fn(),
    findByIdAndUserId: vi.fn(),
    ensureUserDetails: vi.fn(),
    removeMember: vi.fn(),
    clearRemovedMember: vi.fn(),
    setMemberRole: vi.fn(),
    setOfficialPublishing: vi.fn(),
    setMemberMaxCredits: vi.fn(),
    updateUserDetails: vi.fn(),
    findMembershipOrgIds: vi.fn(),
    findPlanHolderOrgIds: vi.fn(),
    findMemberUserIds: vi.fn(),
  });

export const createMockCreditTransactionRepository = (): MockedObject<ICreditTransactionRepository> =>
  vi.mocked({
    ...createMockRepository<ICreditTransactionDocument>(),
    createTransaction: vi.fn() as MockedFunction<ICreditTransactionRepository['createTransaction']>,
    findByUserId: vi.fn(),
    findByPaymentIntentId: vi.fn(),
    updateTransactionStatus: vi.fn(),
    markPurchaseReversed: vi.fn(),
    rekeyTransaction: vi.fn(),
    findUnreversedPurchase: vi.fn(),
    findByOwnerWithFilters: vi.fn(),
    queryLedgerPage: vi.fn(),
    dailyNetCreditsForOwner: vi.fn(),
    findAdminAdjustmentsForUser: vi.fn(),
    apiKeyUsageForOwner: vi.fn(),
    sourceUsageForOwner: vi.fn(),
    usageTotalForOwner: vi.fn(),
  });

/**
 * Mock a research task
 * @param value - Partial<IResearchTask> - The value to override the default data
 * @returns IResearchTask - The mock research task
 */
export const mockResearchTask = (value: Partial<IResearchTask> = {}): IResearchTask => {
  const baseTask = {
    id: 'test-task-id',
    userId: 'test-user-id',
    researchAgentId: 'test-research-agent-id',
    title: 'test-research-task-title',
    description: 'test-research-task-description',
    createdAt: new Date(),
    updatedAt: new Date(),
    status: ResearchTaskStatus.PENDING,
    executionType: ResearchTaskExecutionType.ON_DEMAND,
  };

  // Default to SCRAPE type with scrape-specific properties
  if (!value.type || value.type === ResearchTaskType.SCRAPE) {
    const scrapeTask = {
      ...baseTask,
      type: ResearchTaskType.SCRAPE,
      url: 'https://example.com',
      urls: ['https://example.com'],
      canDiscoverLinks: true,
      discoveredLinks: [],
      content: '',
    };
    return Object.assign(scrapeTask, value) as IResearchTask;
  }

  // Handle DEEP_RESEARCH type with deep research specific properties
  if (value.type === ResearchTaskType.DEEP_RESEARCH) {
    const deepResearchTask = {
      ...baseTask,
      type: ResearchTaskType.DEEP_RESEARCH,
      topic: 'test research topic',
      maxDepth: 7,
    };
    return Object.assign(deepResearchTask, value) as IResearchTask;
  }

  // Default fallback
  const mock = {
    ...baseTask,
    type: ResearchTaskType.SCRAPE,
    url: 'https://example.com',
    urls: ['https://example.com'],
    canDiscoverLinks: true,
    discoveredLinks: [],
    content: '',
  };

  return Object.assign(mock, value) as IResearchTask;
};

/**
 * Mock a research agent
 * @param value - Partial<IResearchAgent> - The value to override the default data
 * @returns IResearchAgent - The mock research agent
 */
export const mockResearchAgent = (value: Partial<IResearchAgent> = {}): IResearchAgent => {
  const mock = {
    id: 'test-agent-id',
    userId: 'test-user-id',
    name: 'test-research-agent-name',
    description: 'test-research-agent-description',
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  return Object.assign(mock, value) as IResearchAgent;
};

// Shared spies, never reset between tests: assert with toHaveBeenCalledWith, not a call count.
export const silentLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  updateMetadata: vi.fn(),
} as unknown as Logger;

// statusLog timestamps are wall-clock, so only the status sequence is pinned.
export const statusLog = (...statuses: string[]) => statuses.map(status => ({ status, timestamp: expect.any(Date) }));

/**
 * Records each partial passed to a mocked repository write. Cloned at call time: pushShareable
 * mutates `users` in place, so mock.calls would also match a write made before the grants were
 * pushed.
 */
export const captureWrites = (update: (...args: never[]) => unknown): unknown[] => {
  const writes: unknown[] = [];
  (update as Mock).mockImplementation(async (partial: unknown) => {
    writes.push(structuredClone(partial));
  });
  return writes;
};
