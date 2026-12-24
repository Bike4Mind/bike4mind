import type { DataHolderRegistry } from '../types';
import { CATALOG_PUBLICATION, ERASURE_FENCE } from './retention';

export const aiHolders = {
  ActiveCodeAgent: {
    kind: 'holder',
    references: [{ path: 'userId', matchBy: 'userId', action: 'deleteDocument' }],
  },
  Agent: {
    kind: 'holder',
    references: [
      { path: 'userId', matchBy: 'userId', action: 'deleteDocument', scope: 'personal' },
      { path: 'userId', matchBy: 'userId', action: 'anonymize' },
      { path: 'users.userId', matchBy: 'userId', action: 'pullFromArray' },
    ],
  },
  AgentOpsSettings: {
    kind: 'holder',
    references: [{ path: 'versions.createdBy', matchBy: 'userId', action: 'anonymize' }],
  },
  CallableFunction: {
    kind: 'holder',
    references: [
      { path: 'userId', matchBy: 'userId', action: 'deleteDocument', where: { ownerType: 'user' } },
      { path: 'grants.userIds', matchBy: 'userId', action: 'pullFromArray' },
      // The admin who marked another person's function `platform`.
      { path: 'platform.setBy', matchBy: 'userId', action: 'anonymize' },
    ],
    // Recipients' reviews name the function, not its owner, so they are deleted before the functions are.
    beforeErasure: ['deleteReviewsOfOwnedCallableFunctions'],
  },
  CallableFunctionCall: {
    kind: 'holder',
    references: [
      { path: 'callerUserId', matchBy: 'userId', action: 'deleteDocument' },
      // A recipient's call is the recipient's record; the function's owner is only named on it.
      { path: 'ownerUserId', matchBy: 'userId', action: 'anonymize' },
    ],
    // A digest of the function's source, not a credential; listed because the name matches the secret pattern.
    secretPaths: ['codeHash'],
  },
  CallableFunctionReview: {
    kind: 'holder',
    references: [{ path: 'userId', matchBy: 'userId', action: 'deleteDocument' }],
  },
  CallableFunctionResult: {
    kind: 'holder',
    references: [{ path: 'callerUserId', matchBy: 'userId', action: 'deleteDocument' }],
  },
  CodeAgentEvent: {
    kind: 'holder',
    references: [
      { path: 'userId', matchBy: 'userId', action: 'deleteDocument' },
      // The approver of a tool request can be someone other than the event's owner.
      { path: 'resolvedBy', matchBy: 'userId', action: 'anonymize' },
    ],
  },
  CuratedCatalogVersion: {
    kind: 'holder',
    // Published versions are append-only: the model rejects every update. The retention job writes
    // `publishedBy` through the raw collection once the period ends; it is not part of the signed manifest.
    references: [
      {
        path: 'publishedBy',
        matchBy: 'userId',
        action: 'retain',
        ...CATALOG_PUBLICATION,
        exportScope: 'reference',
      },
    ],
  },
  DataLake: {
    kind: 'holder',
    references: [
      // A personal lake goes; an organization's lake stays with its creator cleared.
      { path: 'createdByUserId', matchBy: 'userId', action: 'deleteDocument', scope: 'personal' },
      { path: 'createdByUserId', matchBy: 'userId', action: 'anonymize' },
      { path: 'lastUpdatedByUserId', matchBy: 'userId', action: 'anonymize' },
    ],
  },
  DataLakeAccessGrant: {
    kind: 'holder',
    references: [
      { path: 'principalId', matchBy: 'userId', action: 'deleteDocument', where: { principalType: 'user' } },
      { path: 'grantedByUserId', matchBy: 'userId', action: 'anonymize' },
    ],
  },
  // Upload bookkeeping on a lake that may be org-owned, so the uploader is attribution, not ownership.
  DataLakeBatch: {
    kind: 'holder',
    references: [{ path: 'userId', matchBy: 'userId', action: 'anonymize' }],
  },
  DataLakeCorpusAction: {
    kind: 'holder',
    references: [
      { path: 'actorUserId', matchBy: 'userId', action: 'anonymize' },
      {
        path: 'principal.principalId',
        matchBy: 'userId',
        action: 'anonymize',
        where: { 'principal.principalKind': 'user' },
      },
      { path: 'principal.onBehalfOfUserId', matchBy: 'userId', action: 'anonymize' },
    ],
  },
  LakeMemorySourceCoverage: {
    kind: 'holder',
    secretPaths: ['token'],
    references: [{ path: 'ownerUserId', matchBy: 'userId', action: 'deleteDocument' }],
  },
  DataLakeFinding: {
    kind: 'holder',
    references: [
      { path: 'assigneeUserId', matchBy: 'userId', action: 'anonymize' },
      { path: 'resolvedByUserId', matchBy: 'userId', action: 'anonymize' },
    ],
  },
  DataLakeHealthSnapshot: {
    kind: 'noUserData',
    note: 'Aggregate health counters per lake and day; names no person.',
    unrelatedPaths: ['measuredMembers'],
  },
  DataLakeGrantOffer: {
    kind: 'holder',
    references: [
      { path: 'offeredByUserId', matchBy: 'userId', action: 'anonymize' },
      { path: 'recipientUserId', matchBy: 'userId', action: 'deleteDocument' },
      {
        path: 'auditPrincipal.principalId',
        matchBy: 'userId',
        action: 'anonymize',
        where: { 'auditPrincipal.principalKind': 'user' },
      },
      { path: 'auditPrincipal.onBehalfOfUserId', matchBy: 'userId', action: 'anonymize' },
    ],
  },
  DataLakeOwnershipOffer: {
    kind: 'holder',
    references: [
      { path: 'offeredByUserId', matchBy: 'userId', action: 'anonymize' },
      { path: 'recipientUserId', matchBy: 'userId', action: 'anonymize' },
      { path: 'priorOwnerUserIds', matchBy: 'userId', action: 'pullFromArray' },
      {
        path: 'auditPrincipal.principalId',
        matchBy: 'userId',
        action: 'anonymize',
        where: { 'auditPrincipal.principalKind': 'user' },
      },
      { path: 'auditPrincipal.onBehalfOfUserId', matchBy: 'userId', action: 'anonymize' },
    ],
  },
  DataLakeProposal: {
    kind: 'holder',
    references: [{ path: 'reviewedByUserId', matchBy: 'userId', action: 'anonymize' }],
  },
  DataLakeResearchConfig: {
    kind: 'holder',
    references: [
      { path: 'createdByUserId', matchBy: 'userId', action: 'anonymize' },
      { path: 'lastUpdatedByUserId', matchBy: 'userId', action: 'anonymize' },
    ],
  },
  DataLakeResearchRun: {
    kind: 'holder',
    references: [{ path: 'startedByUserId', matchBy: 'userId', action: 'anonymize', alsoRedact: ['apiKeyId'] }],
  },
  DataLakeSpendNotification: {
    kind: 'holder',
    references: [{ path: 'recipientUserIds', matchBy: 'userId', action: 'pullFromArray' }],
  },
  DeepAgentCharter: {
    kind: 'holder',
    references: [{ path: 'identity.ownerUserId', matchBy: 'userId', action: 'deleteDocument' }],
  },
  DeepAgentEpisode: {
    kind: 'viaParent',
    parent: 'DeepAgentCharter',
    foreignKey: 'agentId',
    parentKey: 'identity.agentId',
  },
  DeepAgentHandoff: {
    kind: 'viaParent',
    parent: 'DeepAgentCharter',
    foreignKey: 'agentId',
    parentKey: 'identity.agentId',
  },
  EmbedConversation: {
    kind: 'holder',
    references: [{ path: 'userId', matchBy: 'userId', action: 'deleteDocument' }],
  },
  // Keyed by a content hash and shared across users: it cannot be resolved to a person by id.
  EmbeddingCache: {
    kind: 'pseudonymous',
    note: 'Embedding vectors keyed by a hash of the embedded text, shared across users and holding no user id.',
  },
  GenerationJob: {
    kind: 'holder',
    references: [
      { path: 'ownerId', matchBy: 'userId', action: 'deleteDocument', where: { ownerType: 'User' } },
      // On an org-owned job the requester is attribution on someone else's document.
      { path: 'requestedBy', matchBy: 'userId', action: 'anonymize' },
    ],
    secretPaths: ['rawProviderError'],
  },
  LakeDigestSubscription: {
    kind: 'holder',
    references: [{ path: 'userId', matchBy: 'userId', action: 'deleteDocument' }],
  },
  LakeDigestClaim: {
    kind: 'holder',
    references: [{ path: 'userId', matchBy: 'userId', action: 'deleteDocument' }],
  },
  LakeFollow: {
    kind: 'holder',
    references: [{ path: 'userId', matchBy: 'userId', action: 'deleteDocument' }],
  },
  LakeAccessEvent: {
    kind: 'holder',
    references: [
      { path: 'principalId', matchBy: 'userId', action: 'anonymize', where: { principalKind: 'user' } },
      { path: 'onBehalfOfUserId', matchBy: 'userId', action: 'anonymize' },
    ],
  },
  // Shares its `_id` with the owning LakeAccessEvent.
  LakeAccessQueryText: {
    kind: 'viaParent',
    parent: 'LakeAccessEvent',
    foreignKey: '_id',
    // The person's own search text, kept apart from the access event that only records them.
    deleteWhenParentAnonymized: true,
  },
  LakeConfigChangeEvent: {
    kind: 'holder',
    references: [
      { path: 'principalId', matchBy: 'userId', action: 'anonymize', where: { principalKind: 'user' } },
      { path: 'onBehalfOfUserId', matchBy: 'userId', action: 'anonymize' },
    ],
  },
  LakeConfigSnapshot: {
    kind: 'holder',
    references: [
      { path: 'config.createdByUserId', matchBy: 'userId', action: 'anonymize' },
      { path: 'config.lastUpdatedByUserId', matchBy: 'userId', action: 'anonymize' },
    ],
  },
  LakeConfigUndoClaim: {
    kind: 'noUserData',
    note: 'Lake and event ids marking which History rows were undone; names no person.',
  },
  LakeMembershipChangeEvent: {
    kind: 'holder',
    references: [
      { path: 'principalId', matchBy: 'userId', action: 'anonymize', where: { principalKind: 'user' } },
      { path: 'onBehalfOfUserId', matchBy: 'userId', action: 'anonymize' },
    ],
  },
  LakeMembershipDecision: {
    kind: 'holder',
    references: [{ path: 'decidedByUserId', matchBy: 'userId', action: 'anonymize' }],
  },
  LakeMembershipRemoval: {
    kind: 'holder',
    references: [{ path: 'actorUserId', matchBy: 'userId', action: 'anonymize' }],
  },
  LakeSkippedFile: {
    kind: 'noUserData',
    note: 'Files a lake connector skipped, identified by source id and path; holds no user reference.',
  },
  LatticeModel: {
    kind: 'holder',
    references: [
      { path: 'userId', matchBy: 'userId', action: 'deleteDocument', scope: 'personal' },
      { path: 'userId', matchBy: 'userId', action: 'anonymize' },
    ],
    // A list of attribute names to group by, not people.
    unrelatedPaths: ['views.views.config.grouping.groupBy'],
  },
  Loop: {
    kind: 'holder',
    references: [{ path: 'userId', matchBy: 'userId', action: 'deleteDocument' }],
  },
  LoopDirective: {
    kind: 'holder',
    references: [
      { path: 'userId', matchBy: 'userId', action: 'deleteDocument' },
      { path: 'replies.userId', matchBy: 'userId', action: 'anonymize' },
    ],
    // Which side replied: 'worker' or 'owner', not a person.
    unrelatedPaths: ['replies.by'],
  },
  LoopEvent: {
    kind: 'holder',
    references: [
      { path: 'userId', matchBy: 'userId', action: 'deleteDocument' },
      // Whoever answered the unsure or asked event.
      { path: 'resolution.by', matchBy: 'userId', action: 'anonymize' },
    ],
    // Who handed the ticket off: 'run' or 'owner', not a person. Who changed the settings: 'owner', 'coach',
    // 'trial' or 'undo'; `config.undoneBy` is the id of the undo event.
    unrelatedPaths: ['handoff.by', 'config.by', 'config.undoneBy'],
  },
  LoopMirror: {
    kind: 'holder',
    references: [{ path: 'userId', matchBy: 'userId', action: 'deleteDocument' }],
  },
  LoopRunnerPresence: {
    kind: 'holder',
    references: [{ path: 'userId', matchBy: 'userId', action: 'deleteDocument' }],
  },
  McpConnection: {
    kind: 'holder',
    references: [
      { path: 'userId', matchBy: 'userId', action: 'deleteDocument', where: { ownerType: 'user' } },
      // An org-published definition carries no tokens; a userId on it is its creator.
      { path: 'userId', matchBy: 'userId', action: 'anonymize', where: { ownerType: 'org' } },
      // A platform connector belongs to the deployment and its key is the platform's; a userId on
      // it is the admin who created it.
      { path: 'userId', matchBy: 'userId', action: 'anonymize', where: { ownerType: 'platform' } },
    ],
    secretPaths: [
      'urlEnc',
      'auth.oauth.manualClientIdEnc',
      'auth.oauth.manualClientSecretEnc',
      'auth.oauth.accessTokenEnc',
      'auth.oauth.refreshTokenEnc',
      'auth.apiKey.valueEnc',
    ],
  },
  McpOAuthClientRegistration: {
    kind: 'noUserData',
    note: 'One dynamic client registration per authorization server and redirect URI, shared by all users; no user field.',
  },
  McpOAuthPending: {
    kind: 'holder',
    references: [{ path: 'userId', matchBy: 'userId', action: 'deleteDocument' }],
    secretPaths: ['stateHash', 'codeVerifierEnc'],
  },
  McpServer: {
    kind: 'holder',
    references: [{ path: 'userId', matchBy: 'userId', action: 'deleteDocument' }],
    secretPaths: ['envVariables.value', 'metadata.webhooks.github.routingToken', 'metadata.webhooks.github.secret'],
    // The person's own GitHub handle and repo owner, removed with the document.
    unrelatedPaths: ['metadata.githubUserId', 'metadata.selectedRepositories.owner'],
  },
  // Deleting the key (MemoryPrincipalKey) crypto-shreds these; the rows themselves go too. The facts are
  // the person's own data: an export decrypts them via MemoryPrincipalKey and omits only the cipher, iv and tag.
  MemoryLedgerEvent: {
    kind: 'holder',
    references: [
      { path: 'ownerUserId', matchBy: 'userId', action: 'deleteDocument' },
      { path: 'principalId', matchBy: 'userId', action: 'deleteDocument', where: { principalKind: 'user' } },
    ],
    secretPaths: ['factCipher', 'factIv', 'factTag', 'embeddingCipher', 'embeddingIv', 'embeddingTag'],
  },
  MemoryPrincipalKey: {
    kind: 'holder',
    // A live key goes; the tombstone `destroy` leaves (no `dek`) is the fence and stays.
    references: [
      { path: 'ownerUserId', matchBy: 'userId', action: 'deleteDocument' },
      { path: 'principalId', matchBy: 'userId', action: 'deleteDocument', where: { principalKind: 'user' } },
      { path: 'ownerUserId', matchBy: 'userId', action: 'retain', ...ERASURE_FENCE, where: { dek: null } },
      {
        path: 'principalId',
        matchBy: 'userId',
        action: 'retain',
        ...ERASURE_FENCE,
        where: { principalKind: 'user', dek: null },
      },
    ],
    secretPaths: ['dek'],
  },
  ModelCatalog: {
    kind: 'noUserData',
    note: 'Model capability and pricing catalogue.',
  },
  ModelDiscoveryRun: {
    kind: 'noUserData',
    note: 'Log of the model discovery job against public aggregator sources.',
    // Model ids, not people.
    unrelatedPaths: ['lifecycleTransitions.replacedBy', 'catalogDiff.blockedBy'],
  },
  ModelDiscoveryState: {
    kind: 'noUserData',
    note: 'Per-model discovery bookkeeping.',
    unrelatedPaths: ['suggestion.replacedBy'],
  },
  NotebookCurationJob: {
    kind: 'holder',
    references: [{ path: 'userId', matchBy: 'userId', action: 'deleteDocument' }],
  },
  // The platform's end-user ids are the key owner's records, so they go with the owner.
  PlatformEndUser: {
    kind: 'holder',
    references: [{ path: 'keyOwnerId', matchBy: 'userId', action: 'deleteDocument' }],
    // Derived from keyOwnerId and endUserId, which the export already carries; it only resolves provider notices.
    secretPaths: ['providerEndUserId'],
    // The platform's ids for its own end users, not Bike4Mind accounts; deleted with the owner's row.
    unrelatedPaths: ['endUserId', 'providerEndUserId'],
  },
  RapidReplyAuditLog: {
    kind: 'holder',
    references: [
      { path: 'userId', matchBy: 'userId', action: 'anonymize', alsoRedact: ['userEmail', 'ipAddress', 'userAgent'] },
    ],
  },
  RapidReplyMapping: {
    kind: 'holder',
    references: [{ path: 'createdBy', matchBy: 'userId', action: 'anonymize' }],
  },
  RapidReplyPrompt: {
    kind: 'holder',
    references: [{ path: 'createdBy', matchBy: 'userId', action: 'anonymize' }],
  },
  RapidReplyResult: {
    kind: 'holder',
    references: [{ path: 'userId', matchBy: 'userId', action: 'deleteDocument' }],
  },
  RepoHistoricalInsights: {
    kind: 'noUserData',
    note: 'Aggregate issue and PR statistics per repository; contributor handles are third-party GitHub profiles, not Bike4Mind users.',
  },
  ResearchAgent: {
    kind: 'holder',
    references: [{ path: 'userId', matchBy: 'userId', action: 'deleteDocument' }],
  },
  ResearchTask: {
    kind: 'holder',
    references: [
      { path: 'userId', matchBy: 'userId', action: 'deleteDocument', scope: 'personal' },
      { path: 'userId', matchBy: 'userId', action: 'anonymize' },
    ],
  },
  SessionAgentConfig: {
    kind: 'holder',
    references: [{ path: 'userId', matchBy: 'userId', action: 'deleteDocument' }],
  },
  SessionToolApproval: {
    kind: 'holder',
    references: [{ path: 'userId', matchBy: 'userId', action: 'deleteDocument' }],
  },
  Skill: {
    kind: 'holder',
    references: [
      { path: 'userId', matchBy: 'userId', action: 'deleteDocument', scope: 'personal' },
      { path: 'userId', matchBy: 'userId', action: 'anonymize' },
      { path: 'users.userId', matchBy: 'userId', action: 'pullFromArray' },
    ],
  },
  SkillBundle: {
    kind: 'holder',
    references: [{ path: 'createdByUserId', matchBy: 'userId', action: 'anonymize' }],
  },
  // The author's own publication, so it goes with them like the rest of their content, even though others
  // may have imported it: their copies are independent Skill documents.
  SkillListing: {
    kind: 'holder',
    references: [
      // A personal listing goes (`purgePersonalSkills`); an organization's stays with its author cleared.
      { path: 'authorUserId', matchBy: 'userId', action: 'deleteDocument', scope: 'personal' },
      { path: 'authorUserId', matchBy: 'userId', action: 'anonymize', alsoRedact: ['authorName'] },
    ],
    secretPaths: ['shareToken'],
  },
  SkillListingImport: {
    kind: 'holder',
    references: [{ path: 'userId', matchBy: 'userId', action: 'deleteDocument' }],
  },
  SkillListingProposal: {
    kind: 'holder',
    references: [
      { path: 'proposerUserId', matchBy: 'userId', action: 'deleteDocument' },
      { path: 'decidedByUserId', matchBy: 'userId', action: 'anonymize' },
    ],
  },
  SkillListingReport: {
    kind: 'holder',
    references: [
      { path: 'reporterId', matchBy: 'userId', action: 'anonymize' },
      { path: 'resolvedBy', matchBy: 'userId', action: 'anonymize' },
    ],
  },
  // Version snapshots carry the author's skill body, so they follow the listing; reviewers are staff.
  SkillListingVersion: {
    kind: 'viaParent',
    parent: 'SkillListing',
    foreignKey: 'listingId',
    attribution: [
      { path: 'reviewerUserId', matchBy: 'userId', action: 'anonymize' },
      { path: 'auditedByUserId', matchBy: 'userId', action: 'anonymize' },
      { path: 'submittedByUserId', matchBy: 'userId', action: 'anonymize' },
    ],
  },
  ToolDefinitionOverride: {
    kind: 'holder',
    references: [
      { path: 'createdBy', matchBy: 'userId', action: 'anonymize' },
      { path: 'lastUpdatedBy', matchBy: 'userId', action: 'anonymize', alsoRedact: ['lastUpdatedByName'] },
    ],
  },
  // Execution telemetry (tool name, timing, error text): kept as platform health data with the identity link removed.
  ToolExecutionLog: {
    kind: 'holder',
    references: [{ path: 'userId', matchBy: 'userId', action: 'anonymize' }],
  },
  ToolModel: {
    kind: 'holder',
    references: [
      { path: 'userId', matchBy: 'userId', action: 'deleteDocument' },
      { path: 'users.userId', matchBy: 'userId', action: 'pullFromArray' },
    ],
  },
  TransformBatch: {
    kind: 'holder',
    references: [{ path: 'ownerUserId', matchBy: 'userId', action: 'deleteDocument' }],
  },
  WorkItem: {
    kind: 'holder',
    references: [
      { path: 'userId', matchBy: 'userId', action: 'deleteDocument', scope: 'personal' },
      { path: 'userId', matchBy: 'userId', action: 'anonymize' },
    ],
    // Who last set the priority, who handed it off and who moved it between stages: roles ('owner', 'run', ...), not people.
    unrelatedPaths: ['prioritySetBy', 'handoffs.by', 'stageHistory.by'],
  },
} satisfies DataHolderRegistry;
