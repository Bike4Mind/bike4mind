export {
  BaseSearchIndex,
  OpenSearchClient,
  type SearchDocument,
  buildSearchIndexSettings,
  buildSearchIndexSettingsForModel,
} from '@bike4mind/fab-pipeline';
export * from './utils';
export * from './ports';
export * from './assertLakeAccess';
export * from './lakeMemoryOwnerId';
export * from './lakeMemoryFence';
export * from './rehomeLakeMemoryToPrincipal';
export * from './classifyLakeAccess';
export * from './resolveLakeReadAccess';
export * from './assembleLakeAccessView';
export * from './authorizeLakeWrite';
// canManageLake + ManageActor are already surfaced via authorizeLakeWrite's re-export; export the
// rest of the pure decision core (owner resolution) by name to avoid a duplicate-export clash.
export {
  canShredLakeMemory,
  isEffectiveOwner,
  isLakeCreator,
  resolveEffectiveOwnerIds,
  resolveLakeManageRung,
  type LakeGrant,
  type SerializeLakeClaim,
} from './manageRule';
export * from './authorizeLakeManage';
// The per-turn manage re-check. Exported so the admin key-mint route screens a lake binding
// with the SAME rule the read path re-derives it with, instead of open-coding a second gate.
export * from './filterStillManagedLakes';
export * from './transferLakeOwnership';
export * from './transferLakeToPlatform';
export * from './lakeOwnershipOffer';
export * from './lakeGrantWriteRule';
export * from './manageLakeGrant';
export * from './lakeGrantOffer';
export * from './lapseDepartedMemberLakeAccess';
export * from './reportKeptPersonalLakeShares';
export * from './lakeOwnershipCandidates';
export * from './authorizeBatchAccess';
export * from './fallbackLakeTags';
export * from './lakeMembershipScope';
export * from './computeLakeHealth';
export * from './applyAdmissionDecision';
export * from './detectAdmissionDuplicates';
export * from './detectLakeInconsistencies';
export * from './detectLakeInconsistenciesModel';
export * from './convergeLakePolicy';
export * from './rebuildLakePassages';
export * from './tagPrefixCollision';
export * from './createDataLake';
export * from './updateDataLake';
export * from './updateFallbackLakeSettings';
export * from './setLakeVisibility';
export * from './listDataLakes';
export * from './describeLakeForViewer';
export * from './listLakeFeed';
export * from './renderLakeDigestEmail';
export * from './runLakeDigest';
export * from './redactLakeForActor';
export * from './browsePublicDataLakes';
export * from './archiveDataLake';
export * from './unarchiveDataLake';
export * from './promoteDataLake';
export * from './setPlatformLakeAccess';
export * from './setPlatformLakeRelease';
export * from './setPlatformLakeBudget';
export * from './demoteDataLake';
export * from './restoreDeletedDataLake';
export * from './deleteDataLake';
export * from './lakeMembership';
export { recordLakeConfigChange } from './recordLakeConfigChange';
export { recordLakeConfigSnapshot } from './recordLakeConfigSnapshot';
export { diffLakeConfig } from './diffLakeConfig';
export * from './recordLakeMembershipChange';
export * from './recordLakeUploadBatch';
export * from './prefixArmMembership';
export * from './prefixArmJoinGate';
export * from './chunkPolicyConflict';
export * from './admissionContract';
export * from './lakeAdmissionGate';
export * from './loadMembershipRepairPlan';
export * from './recordMembershipDecision';
export * from './recordMembershipTransitions';
export * from './recordCreatedFileJoins';
export * from './executeLakeMembershipRepair';
export * from './removeFileFromDataLake';
export * from './addFileToDataLake';
export * from './setDataLakeFileTags';
export * from './acceptDataLakePurge';
export * from './purgeDataLakeDocument';
export * from './cleanupDeletedDataLake';
export * from './purgeDataLakeConnectionFiles';
export * from './recomputeLakeStats';
export * from './reconcileStuckBatches';
export * from './reconcileStuckTaxonomy';
export * from './applyTaxonomySuggestions';
export * from './dismissTaxonomySuggestion';
export * from './getDynamicDataLakeTags';
export * from './narrowLakeAccessToSession';
export * from './sessionLakeAdmission';
export * from './resolveFollowedLakeIds';
export * from './vetPreauthorizedLakeIds';
export * from './embeddingMismatch';
export * from './retrievalUnavailable';
export * from './supersession';
export * from './getDataLakePrompts';
export * from './semanticDataLakeSearch';
export * from './dataLakeSearchMetrics';
export * from './boundedTopK';
export * from './resolveSearchBudgets';
export * from './resolveSpendLevers';
export * from './resolveIngestSpendScope';
export * from './enforceEmbeddingSpendGate';
export * from './reserveOwnerEmbeddingSpend';
export * from './assertLakeCountWithinCap';
export * from './resolveLakeSpendAddressees';
export * from './spendNotificationKeys';
export * from './renderSpendNotificationEmail';
export * from './renderOwnershipOfferEmail';
export * from './renderGrantOfferEmail';
export * from './notifyKeptPersonalLakeShares';
export * from './sendDataLakeSpendNotification';
export * from './resolveLakeAuditRetention';
export * from './openSearchVectorSearch';
export * from './openSearchChunkAdapter';
export * from './openSearchRetrievalIndex';
export * from './attributeAccessedLakes';
export * from './recordLakeAccessEvent';
export * from './assembleLakeConfigHistory';
export * from './lakeChangeUndoability';
export * from './undoLakeConfigChange';
export * from './diffLakeMembership';
export * from './canonicalSourceKey';
export * from './applyCorpusAction';
export * from './recordLakeFindings';
export * from './proposeDataLakeContent';
export * from './reviewDataLakeProposal';
