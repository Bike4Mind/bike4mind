import type { ArtifactCompileRequest, ArtifactCompileResult } from './artifactCompile';
import type { HostBridgeApi } from './hostBridge';
import type { InstalledAppOpenResult, InstalledAppsSnapshot, InstalledAppUninstallResult } from './installedApps';
import type { HostConnectionsApi, HostInstallApi } from './hostConnection';
import type { HostResult } from './hostProtocol';
import type { SkinSummary, SoundPackSummary } from './mods';
import type { StudioApi } from './studioIpc';
import type { LibraryApi } from './library';
import type { AccountFilesApi } from './accountFiles';
import type { DictationApi } from './dictation';
import type { BobApi } from './bob';
import type { ProductionDirectApi, ProductionsApi, ProductionsEditingApi } from './productions';
import type { RolePolicy } from './orchestration';
import type { AppWorktree, SessionWorktreeRemoval, WorktreeSweepItem } from './worktreeRemoval';
import type { LoopApproveRequest, LoopApproveResult, LoopRunnerSettings, LoopRunnerState } from './loopRunner';
import type {
  AnswerLocalEventRequest,
  OverrideLocalDirectiveRequest,
  CreateLocalLoopRequest,
  CreateLocalTicketRequest,
  LocalLoopDetail,
  LocalLoopsResult,
  LocalLoopSummary,
  LocalTicket,
  UpdateLocalLoopRequest,
  UpdateLocalTicketRequest,
} from './localLoops';
import type { RunSpend } from './runSpend';
import type { NewWebChatRequest } from './webLinkedChat';
import type { AttentionNotice, AttentionOpenEvent, NotifyScope } from './attention';
import type { AppMenuAction, RendererErrorReport } from './appShell';
import type { AccountBilling, AccountCredits, AccountProfile, AccountSelection, SubscribePlanResult } from './account';
import type { FeedbackSubmitResult } from './feedback';
import type { AccountPage, AuthState, EnvironmentSelection, SetEnvironmentResult } from './auth';
import type {
  ChromeHostsResult,
  BrowserCookieProfile,
  BrowserCookieState,
  ChromeProfilesResult,
  CookieImportRequest,
  CookieImportResult,
  CookieImportState,
  CookieRetention,
} from './browserCookies';
import type {
  ClaudeImportKind,
  ClaudeImportResult,
  ClaudeImportState,
  ClaudeRemoveResult,
  SyncHintId,
} from './claudeImport';
import type { CapabilityLedgerState } from './capabilities';
import type { McpMutationResult, McpServerInput, McpServersState } from './mcp';
import type {
  ModelServerAddInput,
  ModelServerLaunchAction,
  ModelServerMutationResult,
  ModelServerProbeInput,
  ModelServerProbeResult,
  ModelServerUpdateInput,
  ModelServerView,
} from './modelServers';
import type {
  AttachmentUploadProgress,
  AttachmentUploadResult,
  ChatArtifactContent,
  ChatArtifactAccessChange,
  ChatArtifactActionResult,
  ChatArtifactCounts,
  ChatArtifactCountsQuery,
  ChatArtifactDownloadResult,
  ChatArtifactUnpublishResult,
  ChatArtifactLibrary,
  ChatArtifactListQuery,
  ChatArtifactVersionContent,
  ChatArtifactVersions,
  ChatArtifactPublish,
  ChatArtifactPublishProgress,
  ChatArtifactPublishRequest,
  ChatAttachmentInput,
  ChatFilePathAction,
  ChatFilePathActionResult,
  ChatFilePathOpenResult,
  ChatFileView,
  ChatImageAction,
  ChatImageActionResult,
  ChatImageRef,
  ChatModelCatalog,
  CreationTool,
  ChatHeldRelay,
  ChatSessionMode,
  ChatSessionExportFormat,
  ChatSessionExportResult,
  ChatReplyExportResult,
  ChatSessionSummary,
  OrchestratorLabel,
  RaiseRunBudgetResult,
  ChatVideoJob,
  ChatVideoLinkResult,
  CreateCodeSessionRequest,
  SpawnSuggestionResult,
  StartSpawnSuggestionRequest,
  StartSideChatRequest,
  SandboxNetworkListScope,
  SandboxNetworkSettings,
  ShellSandboxSetting,
  StartSideChatResult,
  ToolAccessState,
  UpdateProjectRequest,
  UpdateProjectResult,
  ContinueAsLocalCopyResult,
} from './chat';
import type { ModelLoadOffer, ModelSettings, UnsupportedModelSetting } from './modelSettings';
import type { DevLogErrorReport, DevLogRecord, DevLogSnapshot } from './devLog';
import type { ShareDirectoryResult } from './directoryRequest';
import type { PrActionResult, PrBarState, PrOption, PrSummaryEvent } from './pullRequest';
import type { PrAutomationDefaults, PrDefaultKey } from './prAutomationDefaults';
import type { ReviewRecordEvent } from './reviewStatus';
import type { LocalContextFit, LocalContextSetting } from './localContextSetting';
import type { LocalImageEndpointResult } from './localImageEndpoint';
import type { SpawnLocation } from './spawnLocation';
import type { SidebarSectionsState } from './sidebarSections';
import type { ComposerDrafts } from './composerDrafts';
import type { WorkspaceChanges } from './workspaceChanges';
import type { SkillsScope, SkillsState } from './skills';
import type {
  PermissionMutationResult,
  PermissionRuleLists,
  PermissionScope,
  PermissionsState,
  RememberedLaunch,
} from './permissions';
import type {
  ApprovalLogExportOptions,
  ApprovalLogExportPreview,
  ApprovalLogExportSaveResult,
} from './approvalLogExport';
import type {
  SkillMarketDetailResult,
  SkillMarketFilters,
  SkillMarketImportRequest,
  SkillMarketImportResult,
  SkillMarketImportsResult,
  SkillMarketListingRef,
  SkillMarketPage,
  SkillMarketWebTarget,
  SkillActionResult,
  SkillLocalRef,
  SkillMarketOrgsResult,
  SkillMyListingsResult,
  SkillPublishRequest,
  SkillSaveRequest,
  SkillSaveResult,
  SkillSubmitResult,
  SkillSubmitVersionRequest,
  SkillUploadPreview,
} from './skillMarket';
import type {
  TerminalAttachment,
  TerminalCreateRequest,
  TerminalCreateResult,
  TerminalDataEvent,
  TerminalInfo,
  TerminalsChangedEvent,
} from './terminal';
import type { UpdateCheckResult, UpdateInstallResult, UpdateState } from './update';
import type { WhatsNewLaunchInfo } from './whatsNewNotes';
import type {
  CuratedCheckResult,
  CuratedList,
  CuratedListSettings,
  CuratedPullResult,
  HfTokenResult,
  HfTokenStatus,
  HubDetailResult,
  HubSearchRequest,
  HubSearchResult,
  InstalledModelsResult,
  MachineView,
  ModelPull,
  ModelPullRequest,
  ModelPullResult,
  ModelRemoveResult,
  ModelStoreLocation,
  ModelRuntimeStatus,
  LoadedModelState,
} from './models';
import type { AccountUsageResult, LocalUsageResult, UsageWindowId } from './usage';
import type { FleetState } from './fleet';
import type { AmbientGlowChoice } from './appearance';
import type { LaunchSignals } from './launchSignals';
import type {
  ModelBuildReport,
  ModelCaptureRequestEvent,
  ModelExportFormat,
  ModelStateUpdate,
  ModelVersion,
  ModelVersionEntry,
  ModelVersionRecordRequest,
  ModelVersionsUpdate,
  ModelViewState,
} from './model3d';
import type { SimulatorFrame, SimulatorPaneInput, SimulatorViewDevice, SimulatorViewState } from './simulator';
import type { OrchestrateMiniPayload } from './orchestrateMini';
import type { WatchDecision, WatchPreferences, WatchPreferencesPatch, WatchSnapshot } from './watch';
import type { CreateWebProjectRequest, WebProjectMembershipRequest, WebProjectsState } from './webProjects';
import type {
  ChatShareInfo,
  ChatShareInviteRequest,
  ChatShareInviteResult,
  ChatShareLinkResult,
  ChatShareTurnOffResult,
} from './chatShare';

/**
 * IPC contract shared by the main process and the preload bridge.
 *
 * Invariant for every channel added here: secrets stay in main. The OAuth device flow runs
 * entirely in the main process so that tokens never enter the renderer, so a channel may
 * return auth STATE (signed in, which account, which environment) but never an access token,
 * refresh token, device code or raw cookie. There is deliberately no "get token" channel:
 * anything that needs a token is a main-process job.
 */
export const IPC_CHANNELS = {
  hostRequest: 'host:request',
  hostNotification: 'host:notification',
  hostList: 'host:list',
  hostConnect: 'host:connect',
  hostDisconnect: 'host:disconnect',
  hostRemove: 'host:remove',
  hostSshAliases: 'host:ssh-aliases',
  hostSshDescribeAll: 'host:ssh-describe-all',
  hostSshAdd: 'host:ssh-add',
  hostSshRoutes: 'host:ssh-routes',
  hostSshManualAdd: 'host:ssh-manual-add',
  hostSshManualCancel: 'host:ssh-manual-cancel',
  hostSshManualState: 'host:ssh-manual-state',
  hostSshManualChanged: 'host:ssh-manual-changed',
  hostSshManualConfirmKey: 'host:ssh-manual-confirm-key',
  hostSshReviewKey: 'host:ssh-review-key',
  hostSshTrustKey: 'host:ssh-trust-key',
  hostInstall: 'host:install',
  hostUpdate: 'host:update',
  hostUninstall: 'host:uninstall',
  /** main -> renderer: one step of an install or update of a remote host program. */
  hostInstallProgress: 'host:install-progress',
  /** Each host's latest unfinished install step, for a renderer that starts listening late. */
  hostInstallProgressReplay: 'host:install-progress-replay',
  /** main -> renderer: the whole host list, on every change of any host's connection state. */
  hostStateChanged: 'host:state-changed',
  studioGet: 'studio:get',
  studioPage: 'studio:page',
  studioJobAction: 'studio:job-action',
  studioPrepare: 'studio:prepare',
  studioCreate: 'studio:create',
  studioPickFiles: 'studio:pick-files',
  studioUploadReference: 'studio:upload-reference',
  studioAssetAction: 'studio:asset-action',
  studioChanged: 'studio:changed',
  libraryPage: 'library:page',
  libraryMedia: 'library:media',
  libraryLocate: 'library:locate',
  accountFilesList: 'files:list',
  accountFilesGet: 'files:get',
  accountFilesPreview: 'files:preview',
  accountFilesRename: 'files:rename',
  accountFilesDelete: 'files:delete',
  accountFilesBulkDelete: 'files:bulk-delete',
  accountFilesDownload: 'files:download',
  accountFilesDownloadMany: 'files:download-many',
  accountFilesReveal: 'files:reveal',
  accountFilesOpen: 'files:open',
  accountFilesUpload: 'files:upload',
  accountFilesCancelUpload: 'files:cancel-upload',
  accountFilesUploadProgress: 'files:upload-progress',
  dictationRequestAccess: 'dictation:request-access',
  dictationOpenSettings: 'dictation:open-settings',
  dictationTranscribe: 'dictation:transcribe',
  bobAvailability: 'bob:availability',
  bobStart: 'bob:start',
  bobRead: 'bob:read',
  bobQuota: 'bob:quota',
  bobScreenshot: 'bob:screenshot',
  bobReport: 'bob:report',
  bobRechecks: 'bob:rechecks',
  bobRecheck: 'bob:recheck',
  bobPublishReport: 'bob:publish-report',
  bobPublishComparison: 'bob:publish-comparison',
  bobDownloadReport: 'bob:download-report',
  bobWatch: 'bob:watch',
  bobUnwatch: 'bob:unwatch',
  bobPanels: 'bob:panels',
  bobSavePanel: 'bob:save-panel',
  bobDeletePanel: 'bob:delete-panel',
  bobReaders: 'bob:readers',
  bobSaveReader: 'bob:save-reader',
  bobDeleteReader: 'bob:delete-reader',
  bobClassify: 'bob:classify',
  bobCompareStart: 'bob:compare-start',
  bobCompareRead: 'bob:compare-read',
  bobCompareCandidates: 'bob:compare-candidates',
  bobCompareWatch: 'bob:compare-watch',
  bobCompareUnwatch: 'bob:compare-unwatch',
  bobHistory: 'bob:history',
  bobUpdateRun: 'bob:update-run',
  bobDeleteRun: 'bob:delete-run',
  /** Bob's own signed-in jar, separate from the browser pane's. Counts and hosts only; see @shared/browserCookies. */
  bobCookiesState: 'bob:cookies-state',
  bobCookiesProfiles: 'bob:cookies-profiles',
  bobCookiesHosts: 'bob:cookies-hosts',
  /** The one Bob call that prompts the Keychain and writes to the jar. */
  bobCookiesImport: 'bob:cookies-import',
  bobCookiesForget: 'bob:cookies-forget',
  bobCookiesClear: 'bob:cookies-clear',
  bobCookiesUsesImported: 'bob:cookies-uses-imported',
  /** main -> renderer push of a watched run's progress. */
  bobRunChanged: 'bob:run-changed',
  bobComparisonChanged: 'bob:comparison-changed',
  productionsList: 'productions:list',
  productionsGet: 'productions:get',
  productionsCreate: 'productions:create',
  productionsDelete: 'productions:delete',
  productionsPoster: 'productions:poster',
  productionsRename: 'productions:rename',
  productionsReorder: 'productions:reorder',
  productionsRenders: 'productions:renders',
  productionsRender: 'productions:render',
  productionsMedia: 'productions:media',
  productionsReveal: 'productions:reveal',
  productionsDirectState: 'productions:direct-state',
  productionsDirectStart: 'productions:direct-start',
  productionsUpdateBrief: 'productions:update-brief',
  productionsUpdateBrandKit: 'productions:update-brand-kit',
  productionsLibraryImages: 'productions:library-images',
  productionsUploadImage: 'productions:upload-image',
  productionsAddContext: 'productions:add-context',
  productionsClearLinkedFolder: 'productions:clear-linked-folder',
  productionsLinkedFolder: 'productions:linked-folder',
  productionsProjectScan: 'productions:project-scan',
  productionsImportProject: 'productions:import-project',
  productionsProjectScreens: 'productions:project-screens',
  productionsImage: 'productions:image',
  productionsEditor: 'productions:editor',
  productionsSaveTimeline: 'productions:save-timeline',
  productionsSaveShots: 'productions:save-shots',
  productionsAction: 'productions:action',
  productionsVariation: 'productions:variation',
  productionsAsset: 'productions:asset',
  productionsSpeechScript: 'productions:speech-script',
  productionsChanged: 'productions:changed',
  getAppInfo: 'app:get-info',
  setTheme: 'app:set-theme',
  authGetState: 'auth:get-state',
  authSignIn: 'auth:sign-in',
  authCancelSignIn: 'auth:cancel-sign-in',
  authSignOut: 'auth:sign-out',
  authSetEnvironment: 'auth:set-environment',
  authRetryIdentity: 'auth:retry-identity',
  authOpenAccountPage: 'auth:open-account-page',
  /** main -> renderer push; the renderer never polls for auth state. */
  authStateChanged: 'auth:state-changed',
  accountGetCredits: 'account:get-credits',
  accountGetProfile: 'account:get-profile',
  accountGetBilling: 'account:get-billing',
  accountSubscribePlan: 'account:subscribe-plan',
  accountPurchaseCredits: 'account:purchase-credits',
  accountSendFeedback: 'account:send-feedback',
  accountGetSelection: 'account:get-selection',
  accountSelectPayer: 'account:select-payer',
  accountSelectionChanged: 'account:selection-changed',
  usageGetHistory: 'usage:get-history',
  usageGetLocal: 'usage:get-local',
  appearanceRecordAmbientGlowChoice: 'appearance:record-ambient-glow-choice',
  fleetGetState: 'fleet:get-state',
  fleetRefresh: 'fleet:refresh',
  fleetSetConsent: 'fleet:set-consent',
  fleetSendNow: 'fleet:send-now',
  /** main -> renderer push of the integration's state; never carries the key. */
  fleetStateChanged: 'fleet:state-changed',
  /** main -> renderer: a model server's slow listing finished, or late effort levels rebuilt the hosted list. */
  chatModelsChanged: 'chat:models-changed',
  chatListSuggestionModels: 'chat:list-suggestion-models',
  chatGetLocalContext: 'chat:get-local-context',
  chatSetLocalContext: 'chat:set-local-context',
  chatGetLocalContextFit: 'chat:get-local-context-fit',
  /** The local image server Direct uses for key frames in local mode; see @shared/localImageEndpoint. */
  chatGetLocalImageEndpoint: 'chat:get-local-image-endpoint',
  chatSetLocalImageEndpoint: 'chat:set-local-image-endpoint',
  /** Where a suggested session starts (SpawnLocation); main pushes `chatSpawnLocation` when it changes. */
  chatGetSpawnLocation: 'chat:get-spawn-location',
  chatSetSpawnLocation: 'chat:set-spawn-location',
  chatSpawnLocation: 'chat:spawn-location',
  chatListCreationTools: 'chat:list-creation-tools',
  chatSettleLocalModel: 'chat:settle-local-model',
  /** The Settings cap on automatic turn extensions; main validates it, see @shared/turnExtensionSetting. */
  chatGetTurnExtensions: 'chat:get-turn-extensions',
  chatSetTurnExtensions: 'chat:set-turn-extensions',
  /** Runs agent shell commands in the sandbox; see main/chat/ShellSandboxPreference. */
  chatGetShellSandbox: 'chat:get-shell-sandbox',
  chatSetShellSandbox: 'chat:set-shell-sandbox',
  /** Host allowlist for network inside the sandbox; see main/chat/SandboxNetworkStore. */
  chatGetSandboxNetwork: 'chat:get-sandbox-network',
  chatSetSandboxNetwork: 'chat:set-sandbox-network',
  chatAddSandboxHost: 'chat:add-sandbox-host',
  chatRemoveSandboxHost: 'chat:remove-sandbox-host',
  /** A tool row's "Allow <host> for this project"; see main/chat/refusedHostAction. */
  chatAllowRefusedHost: 'chat:allow-refused-host',
  chatGetModelSettings: 'chat:get-model-settings',
  chatGetUnsupportedModelSettings: 'chat:get-unsupported-model-settings',
  chatSetModelSettings: 'chat:set-model-settings',
  chatGetModelLoadOffer: 'chat:get-model-load-offer',
  chatSetSessionOrchestratorLabel: 'chat:set-session-orchestrator-label',
  chatSetSessionOrchestrate: 'chat:set-session-orchestrate',
  chatRaiseRunBudget: 'chat:raise-run-budget',
  chatGetRolePolicy: 'chat:get-role-policy',
  chatSetRolePolicy: 'chat:set-role-policy',
  chatConfirmArchive: 'chat:confirm-archive',
  chatExportSession: 'chat:export-session',
  chatExportReply: 'chat:export-reply',
  chatRevealExport: 'chat:reveal-export',
  chatSessionMarkdown: 'chat:session-markdown',
  chatExportLocalData: 'chat:export-local-data',
  chatListSessions: 'chat:list-sessions',
  chatCreateSession: 'chat:create-session',
  chatTemporaryLeave: 'chat:temporary-leave',
  chatTemporaryUndo: 'chat:temporary-undo',
  chatTemporaryCommit: 'chat:temporary-commit',
  chatContinueAsLocalCopy: 'chat:continue-as-local-copy',
  chatUpdateProject: 'chat:update-project',
  chatPickProjectDirectory: 'chat:pick-project-directory',
  chatLaunchSignals: 'chat:launch-signals',
  chatWorkspaceChanges: 'chat:workspace-changes',
  chatAddContextDirectory: 'chat:add-context-directory',
  chatRemoveContextDirectory: 'chat:remove-context-directory',
  chatInspectWorktreeRemoval: 'chat:inspect-worktree-removal',
  chatListWorktrees: 'chat:list-worktrees',
  chatRemoveWorktrees: 'chat:remove-worktrees',
  chatRevealWorktree: 'chat:reveal-worktree',
  chatRevealSessionFolder: 'chat:reveal-session-folder',
  chatSuggestNextPrompt: 'chat:suggest-next-prompt',
  chatGetRunSpend: 'chat:get-run-spend',
  chatGetHeldRelays: 'chat:get-held-relays',
  chatResolveHeldRelay: 'chat:resolve-held-relay',
  chatStartSpawnSuggestion: 'chat:start-spawn-suggestion',
  chatStartSideChat: 'chat:start-side-chat',
  chatDismissSpawnSuggestion: 'chat:dismiss-spawn-suggestion',
  chatPickAttachments: 'chat:pick-attachments',
  chatAddAttachments: 'chat:add-attachments',
  /** Stops a pickAttachments or addAttachments batch, or one file of it. */
  chatCancelAttachmentUpload: 'chat:cancel-attachment-upload',
  /** main -> renderer push: where an attachment batch the window started stands (AttachmentUploadProgress). */
  chatAttachmentUploadProgress: 'chat:attachment-upload-progress',
  chatImageAction: 'chat:image-action',
  chatCheckFilePaths: 'chat:check-file-paths',
  chatOpenFilePath: 'chat:open-file-path',
  chatReadFilePath: 'chat:read-file-path',
  chatFilePathAction: 'chat:file-path-action',
  chatListArtifacts: 'chat:list-artifacts',
  chatReadArtifact: 'chat:read-artifact',
  chatArtifactCounts: 'chat:artifact-counts',
  chatListArtifactVersions: 'chat:list-artifact-versions',
  chatReadArtifactVersion: 'chat:read-artifact-version',
  chatReadArtifactThumbnail: 'chat:read-artifact-thumbnail',
  chatPublishArtifact: 'chat:publish-artifact',
  chatReadArtifactPublishState: 'chat:read-artifact-publish-state',
  chatRenameArtifact: 'chat:rename-artifact',
  chatSetArtifactAccess: 'chat:set-artifact-access',
  chatDeleteArtifact: 'chat:delete-artifact',
  chatUnpublishArtifact: 'chat:unpublish-artifact',
  chatDownloadArtifact: 'chat:download-artifact',
  /** main -> renderer push, one per publish step. */
  chatArtifactPublishProgress: 'chat:artifact-publish-progress',
  artifactsCompile: 'artifacts:compile',
  chatListVideoJobs: 'chat:list-video-jobs',
  chatCancelVideoJob: 'chat:cancel-video-job',
  chatRecheckVideoJob: 'chat:recheck-video-job',
  chatOpenVideo: 'chat:open-video',
  chatSaveVideo: 'chat:save-video',
  chatCopyVideoLink: 'chat:copy-video-link',
  chatListSkills: 'chat:list-skills',
  /**
   * The one way a project's skills become loadable. Renderer -> main only, driven by the
   * picker's trust prompt: a project skill is instruction text that arrived with a clone, so
   * nothing the MODEL can reach may widen this - the same rule as toolsGrantAccess.
   */
  chatSetProjectSkillsTrusted: 'chat:set-project-skills-trusted',
  skillMarketBrowse: 'skills:market-browse',
  skillMarketRecommended: 'skills:market-recommended',
  skillMarketListing: 'skills:market-listing',
  /** Only from the Import / Update buttons: it writes a skill to the user's account. */
  skillMarketImport: 'skills:market-import',
  skillMarketImports: 'skills:market-imports',
  skillMarketOpenOnWeb: 'skills:market-open-on-web',
  skillMarketReadLocal: 'skills:market-read-local',
  skillMarketPickUpload: 'skills:market-pick-upload',
  /** The writes below run only from a click in the upload dialog or My listings. */
  skillMarketSave: 'skills:market-save',
  skillMarketOrgs: 'skills:market-orgs',
  skillMarketPublish: 'skills:market-publish',
  skillMarketSubmitVersion: 'skills:market-submit-version',
  skillMarketMine: 'skills:market-mine',
  skillMarketWithdraw: 'skills:market-withdraw',
  skillMarketCopyShareLink: 'skills:market-copy-share-link',
  skillMarketOpenSource: 'skills:market-open-source',
  mcpGetServers: 'mcp:get-servers',
  mcpAddServer: 'mcp:add-server',
  mcpUpdateServer: 'mcp:update-server',
  mcpRemoveServer: 'mcp:remove-server',
  mcpSetServerEnabled: 'mcp:set-server-enabled',
  mcpReconnectServer: 'mcp:reconnect-server',
  /** main -> renderer push; a server changed state, which the renderer never polls for. */
  mcpServersChanged: 'mcp:servers-changed',
  modelServersList: 'servers:list',
  modelServersProbe: 'servers:probe',
  modelServersAdd: 'servers:add',
  modelServersUpdate: 'servers:update',
  modelServersRemove: 'servers:remove',
  modelServersCheck: 'servers:check',
  modelServersProbedHardware: 'servers:probed-hardware',
  modelServersLaunch: 'servers:launch',
  /** main -> renderer push; a server was added, changed, or its health was rechecked. */
  modelServersChanged: 'servers:changed',
  toolsGetAccess: 'tools:get-access',
  toolsGrantAccess: 'tools:grant-access',
  toolsRevokeAccess: 'tools:revoke-access',
  /**
   * Standing permission rules. Renderer -> main only, from Settings: like toolsGrantAccess,
   * nothing the MODEL can reach may write a rule.
   */
  permissionsGetState: 'permissions:get-state',
  permissionsSetRules: 'permissions:set-rules',
  permissionsSetSharing: 'permissions:set-sharing',
  permissionsForgetLaunch: 'permissions:forget-launch',
  permissionsExportApprovalSummary: 'permissions:export-approval-summary',
  permissionsApprovalLogExportPreview: 'permissions:approval-log-export-preview',
  permissionsApprovalLogExportSave: 'permissions:approval-log-export-save',
  capabilitiesGetState: 'capabilities:get-state',
  capabilitiesRevoke: 'capabilities:revoke',
  /**
   * Import from Claude, Settings only. No channel takes a path: folders and export files are
   * picked through native dialogs in main, and the importer only ever reads them.
   */
  claudeImportGetState: 'claude:get-import-state',
  claudeImportSetCodeSettings: 'claude:set-code-import',
  claudeImportPickCodeFolder: 'claude:pick-code-folder',
  claudeImportSyncCode: 'claude:sync-code',
  claudeImportChatExport: 'claude:import-chat-export',
  claudeImportSetWatchFolder: 'claude:set-watch-folder',
  claudeImportRemove: 'claude:remove-imported',
  claudeImportSetWebSettings: 'claude:set-web-import',
  claudeImportSyncWeb: 'claude:sync-web',
  claudeImportDismissHint: 'claude:dismiss-hint',
  claudeImportWatchWebChat: 'claude:watch-web-chat',
  claudeImportResolveWebParts: 'claude:resolve-web-parts',
  claudeImportOpenWebPart: 'claude:open-web-part',
  /** main -> renderer push of the import state. */
  claudeImportStateChanged: 'claude:import-state-changed',
  /** main -> renderer push, batched: imported sessions were added or changed, so re-list. */
  claudeImportedSessionsChanged: 'claude:imported-sessions-changed',
  /** One synced chat's transcript moved (a live reply); the sidebar does not need to re-list. */
  claudeImportedSessionUpdated: 'claude:imported-session-updated',
  updateGetState: 'update:get-state',
  updateCheck: 'update:check',
  updateDownload: 'update:download',
  /** Hide the floating update notice for one version; main persists it. */
  updateDismiss: 'update:dismiss',
  /** The one channel that can end this process. Main gates it on work in flight. */
  updateInstall: 'update:install',
  /** main -> renderer push; a check, a download or an install offer changed state. */
  updateStateChanged: 'update:state-changed',
  loopRunnerGetState: 'loops:get-state',
  loopRunnerSetSettings: 'loops:set-settings',
  loopRunnerSetOpenAtLogin: 'loops:set-open-at-login',
  /** Asks for the loop's folder in a native dialog, then saves the policy. */
  loopRunnerApprove: 'loops:approve',
  loopRunnerRevoke: 'loops:revoke',
  /** main -> renderer push of the whole LoopRunnerState. */
  loopRunnerStateChanged: 'loops:state-changed',
  /** Desktop-owned loops (shared/localLoops.ts), `localloops:` (lowercase: ipc.test.ts). Every reply is a LocalLoopsResult. */
  localLoopsList: 'localloops:list',
  /** The admin's EnableLoops, last known for this account; main pushes localLoopsChanged when it flips. */
  localLoopsEnabled: 'localloops:enabled',
  localLoopsGet: 'localloops:get',
  localLoopsCreateLoop: 'localloops:create-loop',
  localLoopsUpdateLoop: 'localloops:update-loop',
  localLoopsDeleteLoop: 'localloops:delete-loop',
  localLoopsSetStatus: 'localloops:set-status',
  localLoopsRunNow: 'localloops:run-now',
  localLoopsCreateTicket: 'localloops:create-ticket',
  /** Edit, move, re-prioritize, block, close or delete a ticket. */
  localLoopsUpdateTicket: 'localloops:update-ticket',
  localLoopsAnswerEvent: 'localloops:answer-event',
  localLoopsOverrideDirective: 'localloops:override-directive',
  localLoopsGetBudget: 'localloops:get-budget',
  localLoopsSetBudget: 'localloops:set-budget',
  /** Native folder picker for a loop's checkout; create/update accept only a folder picked here. */
  localLoopsPickFolder: 'localloops:pick-folder',
  /** main -> renderer push: these loops changed; refetch them. */
  localLoopsChanged: 'localloops:changed',
  /** This launch's current, previous and seen versions, for the What's new card and section. */
  whatsNewGetLaunchInfo: 'whatsnew:get-launch-info',
  /** Record that the after-update card for this version was dismissed or opened. */
  whatsNewMarkSeen: 'whatsnew:mark-seen',
  modelsGetStatus: 'models:get-status',
  modelsListInstalled: 'models:list-installed',
  modelsSearch: 'models:search',
  modelsGetDetail: 'models:get-detail',
  modelsListCurated: 'models:list-curated',
  modelsGetCuratedPull: 'models:get-curated-pull',
  modelsCheckCurated: 'models:check-curated',
  /** Check now on the list itself: skips the 6 h throttle; the result arrives as modelsCuratedChanged. */
  modelsCheckCuratedList: 'models:check-curated-list',
  modelsCuratedSettings: 'models:curated-settings',
  modelsCuratedSetEnabled: 'models:curated-set-enabled',
  /** main -> renderer push; the curated list or its check status changed. */
  modelsCuratedChanged: 'models:curated-changed',
  modelsListPulls: 'models:list-pulls',
  /** Starts a download; resolves when it finishes, fails or is cancelled. */
  modelsPull: 'models:pull',
  modelsCancelPull: 'models:cancel-pull',
  /** Continues a pull paused by a dropped connection; resolves like `modelsPull`. */
  modelsResumePull: 'models:resume-pull',
  modelsDismissPull: 'models:dismiss-pull',
  modelsRemove: 'models:remove',
  modelsGetStoreLocation: 'models:get-store-location',
  modelsGetLoadedState: 'models:get-loaded-state',
  /** Hugging Face sign-in: whether a token is saved, save one, forget it. None of them returns the token. */
  modelsGetHfAccess: 'models:get-hf-access',
  modelsSaveHfAccess: 'models:save-hf-access',
  modelsClearHfAccess: 'models:clear-hf-access',
  modelsHfAccessChanged: 'models:hf-access-changed',
  /** main -> renderer push of every pull in flight or failed. */
  modelsPullsChanged: 'models:pulls-changed',
  /** main -> renderer push: a pull finished or a model was removed. */
  modelsInstalledChanged: 'models:installed-changed',
  /**
   * Where the agent's browser should be drawn, if anywhere. Renderer -> main only: the view is
   * an overlay the renderer cannot see, so the renderer is the only thing that knows where the
   * hole it has left for it actually is.
   */
  browserSetPane: 'browser:set-pane',
  /**
   * A still of the page the pane is holding off screen, for the renderer to draw in its place.
   * Renderer -> main.
   */
  browserFreezeFrame: 'browser:freeze-frame',
  /**
   * Open what the user typed in the pane's url bar. Renderer -> main.
   *
   * The USER's navigation, not the agent's, so it goes nowhere near the tool approval gate -
   * but main still resolves the address itself, because the http/https rule is not the
   * renderer's to enforce. See @shared/browserUrl.
   */
  browserNavigate: 'browser:navigate',
  /**
   * Show an HTML artifact full-size in a conversation's browser. Renderer -> main.
   *
   * Carries the content, never a url: main stores it and mints the `b4m-artifact:` address
   * itself, so the url bar's refusal of the app's own schemes stays intact.
   */
  browserOpenArtifact: 'browser:open-artifact',
  /** Back, forward or reload from the pane's url bar. Renderer -> main. */
  browserGo: 'browser:go',
  /** Open, switch to or close a tab from the pane's tab strip. Renderer -> main. */
  browserTab: 'browser:tab',
  /**
   * main -> renderer push; one conversation's page moved, started loading, or failed to.
   *
   * Everything the url bar draws arrives on this one channel, because it all changes together:
   * a navigation is also what settles whether there is anything to go back to.
   */
  browserPageState: 'browser:page-state',
  /**
   * The live iOS Simulator view (macOS). Renderer -> main: read the state, list devices, attach
   * or detach a device, and the user's own touches from the pane, which are the user acting and
   * so never reach the tool approval gate. See @shared/simulator.
   */
  simulatorGetState: 'simulator:get-state',
  simulatorListDevices: 'simulator:list-devices',
  simulatorAttach: 'simulator:attach',
  simulatorDetach: 'simulator:detach',
  simulatorInput: 'simulator:input',
  /** main -> renderer push: the view's status changed (attached, live, failed). */
  simulatorState: 'simulator:state',
  /** main -> renderer push: one JPEG frame of the attached screen, at up to 10 a second. */
  simulatorFrame: 'simulator:frame',
  /**
   * The 3D model pane. Main owns each conversation's open file and every write (main/chat/model3d/ModelLiveViews.ts);
   * the renderer builds in the sandboxed b4m-model: engine and reports back. See @shared/model3d.
   */
  modelGetState: 'model:get-state',
  /** Renderer -> main: the user picked a file to view (open dialog in main). */
  modelOpenDialog: 'model:open-dialog',
  modelClose: 'model:close',
  modelReadAsset: 'model:read-asset',
  modelBuildReport: 'model:build-report',
  modelWriteGlb: 'model:write-glb',
  modelSetParam: 'model:set-param',
  /** Renderer -> main: save an export the user asked for (save dialog in main). */
  modelSaveExport: 'model:save-export',
  modelSetRecording: 'model:set-recording',
  modelCaptureResult: 'model:capture-result',
  /** main -> renderer push: the open model changed (opened, edited on disk, closed). */
  modelState: 'model:state',
  /** main -> renderer push: render these views of the current model and answer on modelCaptureResult. */
  modelCaptureRequest: 'model:capture-request',
  /** Renderer -> main: kept builds of a conversation's model (main/chat/model3d/ModelVersionStore.ts). */
  modelListVersions: 'model:list-versions',
  modelRecordVersion: 'model:record-version',
  modelWantsVersion: 'model:wants-version',
  modelRestoreVersion: 'model:restore-version',
  /** main -> renderer push: a conversation kept a new version. */
  modelVersions: 'model:versions',
  /**
   * Importing the user's own Chrome cookies, per site. Renderer -> main, every one of them.
   *
   * There is no tool behind any of these and no model-reachable path to one: an import happens
   * because the user clicked it in the pane's menu and named the sites. See @shared/browserCookies.
   */
  browserCookiesGetState: 'browser:cookies-get-state',
  browserCookiesSetRetention: 'browser:cookies-set-retention',
  browserCookiesListProfiles: 'browser:cookies-list-profiles',
  /** The chooser's site list. Reads host names only - no Keychain prompt, nothing decrypted. */
  browserCookiesListHosts: 'browser:cookies-list-hosts',
  /** The one call that prompts the Keychain and writes to the jar. */
  browserCookiesImport: 'browser:cookies-import',
  browserCookiesForget: 'browser:cookies-forget',
  /** Empties the partition, not only the imported rows. See CookieImporter.clear. */
  browserCookiesClear: 'browser:cookies-clear',
  /** main -> renderer push; what the pane's standing indicator draws. */
  browserCookiesChanged: 'browser:cookies-changed',
  /**
   * The developer log. All but devLogReportError belong to the dev window alone, and none of
   * them is reachable from a tool or from a reply: the window is opened by a chord the user
   * presses. devLogReportError is the one any window may call, and its input is untrusted.
   *
   * Source-agnostic by design - see @shared/devLog. Adding a source to the log adds nothing
   * here.
   */
  devLogGetSnapshot: 'devlog:get-snapshot',
  devLogClear: 'devlog:clear',
  /** The dev window's copy button. Main owns the clipboard; the window sends what it is showing. */
  devLogCopy: 'devlog:copy',
  /** main -> renderer push; a batch of newly captured records, coalesced in the sink. */
  devLogRecords: 'devlog:records',
  /** Renderer -> main, fire-and-forget (no reply). A caught renderer failure; main validates and rate-limits it. */
  devLogReportError: 'devlog:report-error',
  /** Renderer -> main only. Main decides what may be opened; see isExternallyOpenable. */
  shellOpenExternal: 'shell:open-external',
  /**
   * A conversation's pull request. Renderer -> main, every one of them a user's click or the
   * conversation coming on screen; nothing the model can reach calls these. The automations
   * (auto-merge in particular) are switched on here and nowhere else.
   */
  prWatch: 'pr:watch',
  prGetState: 'pr:get-state',
  prBind: 'pr:bind',
  prDismiss: 'pr:dismiss',
  prRefresh: 'pr:refresh',
  prSetOption: 'pr:set-option',
  /** The Settings auto-fix attempt budget; main validates it, see @shared/autoFixSetting. */
  prGetAutoFixAttempts: 'pr:get-auto-fix-attempts',
  prSetAutoFixAttempts: 'pr:set-auto-fix-attempts',
  /** The Settings defaults a newly bound PR's automations start from; see @shared/prAutomationDefaults. */
  prGetAutomationDefaults: 'pr:get-automation-defaults',
  prSetAutomationDefault: 'pr:set-automation-default',
  /** main -> renderer push; one conversation's bar changed. */
  prStateChanged: 'pr:state-changed',
  /** The sidebar's PR icons. The read is of stored state only and never reaches GitHub. */
  prGetSummaries: 'pr:get-summaries',
  /** main -> renderer push; one conversation's sidebar PR icon changed. */
  prSummaryChanged: 'pr:summary-changed',
  prGetReviews: 'pr:get-reviews',
  prReviewChanged: 'pr:review-changed',
  /** The user's sidebar sections. Every change answers with the whole state. */
  sidebarGetSections: 'sidebar:get-sections',
  sidebarCreateSection: 'sidebar:create-section',
  sidebarRenameSection: 'sidebar:rename-section',
  sidebarDeleteSection: 'sidebar:delete-section',
  sidebarMoveSession: 'sidebar:move-session',
  /** Unsent composer text per conversation; see @shared/composerDrafts. */
  composerDraftsList: 'drafts:list',
  composerDraftsSave: 'drafts:save',
  /**
   * The user's terminals; see @shared/terminal. Input and resize are one-way sends rather than
   * invokes: a keystroke has nothing to wait for, and a round trip each would be felt.
   */
  terminalList: 'terminal:list',
  terminalCreate: 'terminal:create',
  terminalAttach: 'terminal:attach',
  terminalDetach: 'terminal:detach',
  terminalInput: 'terminal:input',
  terminalResize: 'terminal:resize',
  terminalRestart: 'terminal:restart',
  terminalClose: 'terminal:close',
  /** main -> renderer push, batched; only to a window attached to that terminal. */
  terminalData: 'terminal:data',
  /** main -> renderer push; one conversation's tab list changed. */
  terminalsChanged: 'terminal:changed',
  /** A session needs the user while the app is in the background; see @shared/attention. */
  attentionNotify: 'attention:notify',
  handoffOpenServerSessions: 'handoff:open-server-sessions',
  /** Bike4Mind projects for the Chat sidebar; see main/chat/ProjectCatalog.ts. */
  webProjectsGetState: 'webprojects:get-state',
  webProjectsRefresh: 'webprojects:refresh',
  webProjectsCreate: 'webprojects:create',
  webProjectsAdd: 'webprojects:add',
  webProjectsRemove: 'webprojects:remove',
  webProjectsOpenOnWeb: 'webprojects:open-on-web',
  /** main -> renderer push: the whole WebProjectsState. */
  webProjectsChanged: 'webprojects:changed',
  /** Sharing a web chat by link or with people; see main/chat/chatShareIpc.ts. */
  chatShareGetInfo: 'chat:share-get-info',
  chatShareCreateLink: 'chat:share-create-link',
  chatShareInvite: 'chat:share-invite',
  chatShareTurnOffLinks: 'chat:share-turn-off-links',
  chatShareOpenOnWeb: 'chat:share-open-on-web',
  attentionClaim: 'attention:claim',
  attentionSetBadge: 'attention:set-badge',
  /** main -> renderer push: the user clicked a notice. */
  attentionOpen: 'attention:open',
  /** A notice clicked while no window was open, waiting for the window it reopened; see takePendingOpen. */
  attentionTakePendingOpen: 'attention:take-pending-open',
  /** main -> renderer push: an app-menu item the renderer carries out (main/appMenu.ts). */
  appMenuAction: 'appmenu:action',
  /** A menu action chosen while no window was open, waiting for the window it reopened. */
  appMenuTakePending: 'appmenu:take-pending',
  /** Renderer -> main: a render error the top-level error boundary caught, for main's log. */
  rendererReportError: 'renderer:report-error',
  /** Which sessions alert (NotifyScope), for Settings; main pushes `attentionNotifyScope` when it changes. */
  attentionGetNotifyScope: 'attention:get-notify-scope',
  attentionSetNotifyScope: 'attention:set-notify-scope',
  attentionNotifyScope: 'attention:notify-scope',
  /** The menu-bar toggle, for Settings; see @shared/watch. */
  watchGetPreferences: 'watch:get-preferences',
  watchSetPreferences: 'watch:set-preferences',
  /** main -> app windows push: a preference changed (e.g. hidden from the menu-bar item itself). */
  watchPreferences: 'watch:preferences',
  /** The mini Tavern window's own surface (preload/mini.ts); refused from any other window. */
  watchGetSnapshot: 'watch:get-snapshot',
  /** main -> mini Tavern push of the latest WatchSnapshot. */
  watchSnapshot: 'watch:snapshot',
  watchRespond: 'watch:respond',
  watchFocusAgent: 'watch:focus-agent',
  watchCloseMini: 'watch:close-mini',
  /** An app window's stage -> main: the OrchestrateMiniPayload the Orchestrate mini window shows, or null. */
  orchestrateMiniPublish: 'orchestrate:mini-publish',
  orchestrateMiniToggle: 'orchestrate:mini-toggle',
  orchestrateMiniGetOpen: 'orchestrate:mini-get-open',
  /** main -> app windows push: the Orchestrate mini window opened or closed. */
  orchestrateMiniOpen: 'orchestrate:mini-open',
  /** The Orchestrate mini window's own surface (preload/orchestrateMini.ts); refused from any other window. */
  orchestrateMiniGetSnapshot: 'orchestrate:mini-get-snapshot',
  /** main -> Orchestrate mini window push of the latest payload, or null. */
  orchestrateMiniSnapshot: 'orchestrate:mini-snapshot',
  orchestrateMiniFocus: 'orchestrate:mini-focus',
  orchestrateMiniClose: 'orchestrate:mini-close',
  /** Rescan userData/mods and return every skin, valid or broken (main/mods). */
  skinsList: 'skins:list',
  /** main -> renderer push after the mods folder changed on disk. */
  skinsChanged: 'skins:changed',
  /** Rescan userData/mods and return every sound pack, valid or broken (main/mods). */
  soundPacksList: 'soundpacks:list',
  /** Pushed with the fresh list when the mods folder changes. */
  soundPacksChanged: 'soundpacks:changed',
  // Installed apps (main/apps). The first five are the main renderer's; installed-app windows
  // are refused on them.
  installedAppsList: 'installedapps:list',
  installedAppsRefresh: 'installedapps:refresh',
  installedAppsOpen: 'installedapps:open',
  installedAppsUninstall: 'installedapps:uninstall',
  /** main -> renderer push whenever the list or a window's running state changes. */
  installedAppsChanged: 'installedapps:changed',
  /** An installed app's `window.b4m` (preload/installedApp.ts); answers only installed-app main frames. */
  installedAppBridgeRequest: 'installedapp:bridge-request',
} as const;

export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS];

export interface AppInfo {
  appVersion: string;
  /** How an unpackaged run's `appVersion` was derived; absent for a packaged build. */
  versionBasis?: string;
  electronVersion: string;
  nodeVersion: string;
  chromeVersion: string;
  /** Lets the renderer, which has no `os`, print paths under it as `~`. */
  homeDirectory: string;
  /** Which release line this build ships on; see main/buildChannel.ts. */
  buildChannel: 'stable' | 'canary';
  /** `process.platform` and `process.arch` of main, e.g. `darwin` / `arm64`. */
  platform: string;
  arch: string;
  /** The OS's own version string (macOS `26.6`, Windows `10.0.26100`), from Electron. */
  osVersion: string;
}

/**
 * The rectangle the renderer has left clear for the agent's browser, in CSS pixels relative to
 * the app window's content area - which is exactly what getBoundingClientRect reports.
 */
export interface BrowserPaneBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * What the renderer is asking for: a conversation's page at these bounds, or nothing.
 *
 * Null bounds mean "show no page" while still naming the conversation, so the answer still
 * carries that conversation's url and the pane can say whether it has anything to show. A null
 * `sessionId` is the same request with nothing to ask about.
 */
export interface BrowserPaneRequest {
  sessionId: string | null;
  bounds: BrowserPaneBounds | null;
}

/**
 * Everything the pane's url bar draws. The empty url is a conversation whose browser has no
 * page, or has been nowhere.
 */
export interface BrowserPaneState {
  url: string;
  canGoBack: boolean;
  canGoForward: boolean;
  loading: boolean;
  /**
   * Why the last load did not arrive, or '' when it did. A failed load usually leaves the
   * PREVIOUS page on screen, so this is the only thing that says so - which is the whole point
   * of carrying it rather than letting the pane show a page that is quietly out of date.
   */
  error: string;
  /**
   * Every tab the conversation has open, in strip order. The fields above are the ACTIVE tab's;
   * main owns which one that is, so the agent switching tabs and the user clicking one are the
   * same push.
   */
  tabs: BrowserTabSummary[];
  /** Null when the conversation has no tab open. */
  activeTabId: number | null;
}

/** One entry in the pane's tab strip. */
export interface BrowserTabSummary {
  /** Stable for the tab's life and never reused within a conversation. */
  id: number;
  title: string;
  url: string;
  loading: boolean;
  /** When an agent tool last took this tab (ms since epoch); absent or 0 if it never has. */
  agentUsedAt?: number;
}

export type BrowserPageStateEvent = BrowserPaneState & { sessionId: string };

/** Which conversation's held page to capture. */
export interface BrowserFreezeFrameRequest {
  sessionId: string;
}

/** Which conversation's browser to send to `url`. The url is resolved again in main. */
export interface BrowserNavigateRequest {
  sessionId: string;
  url: string;
}

/** An HTML artifact to show full-size in `sessionId`'s browser. */
export interface BrowserOpenArtifactRequest {
  sessionId: string;
  title: string;
  content: string;
  /** Names the artifact, so a tab still showing it is switched to rather than opened again. */
  artifactKey?: string;
}

/** The history controls, which take no url. */
export type BrowserGoAction = 'back' | 'forward' | 'reload';

export interface BrowserGoRequest {
  sessionId: string;
  action: BrowserGoAction;
}

export type BrowserTabAction = 'new' | 'select' | 'close';

/** `tabId` names the tab for select and close; new ignores it. */
export interface BrowserTabRequest {
  sessionId: string;
  action: BrowserTabAction;
  tabId?: number;
}

/** The request half of starting a session; see CreatedSession for the reply. */
export interface CreateSessionRequest {
  /**
   * The user sidebar section the new session belongs to. The renderer places the new session in it
   * right after the host creates it, before the row first shows.
   */
  sectionId?: string;
  /** Omitted means Chat. Code sessions start through their own request; see CreateCodeSessionRequest. */
  mode?: Exclude<ChatSessionMode, 'code'>;
  /**
   * A chat draft's first send, asking for a chat synced with the web. Main honours it only while
   * web sync is on and the send can be a web turn, and starts a local chat otherwise.
   */
  web?: NewWebChatRequest;
  /** A Chat session that is deleted once the user leaves it; main never starts a web chat for one. */
  temporary?: boolean;
}

/**
 * A new session, plus the sidebar sections as main left them when the request named a section.
 * The renderer applies both together, so the row's first render is already inside the section.
 *
 * `placementFailed` means a section was asked for but the change could not be saved; the
 * session still exists and starts in the default groups.
 */
export interface CreatedSession {
  session: ChatSessionSummary;
  sidebarSections?: SidebarSectionsState;
  placementFailed?: boolean;
}

/** What session/setArchived asks before archiving a parent with sub-sessions. */
export type ArchiveQuestion = NonNullable<HostResult<'session/setArchived'>['confirmationRequired']>;

/** The user's yes, with the finished sub-sessions they chose to archive along with the parent. */
export type ArchiveAnswer = { confirmed: true; archiveChildIds: string[] };

/** A Code session's create request, plus the same optional section the Chat one takes. */
export type PlacedCodeSessionRequest = CreateCodeSessionRequest & CreateSessionRequest;

/** A Code session's create reply - `ok: false` never carries placement. */
export type PlacedCodeSessionResult = ({ ok: true } & CreatedSession) | { ok: false; error: string };

/** The whole surface exposed on `window.b4m`. Mirrored in src/preload/index.d.ts. */
/**
 * Everything the mini Tavern window can reach, exposed as `window.b4mMini` by preload/mini.ts. Kept
 * this narrow on purpose: the window floats over other apps all day, so it gets the watch snapshot
 * and three actions, not the chat, auth or filesystem surface of `window.b4m`.
 */
export interface MiniTavernApi {
  getSnapshot(): Promise<WatchSnapshot>;
  onSnapshot(listener: (snapshot: WatchSnapshot) => void): () => void;
  /** Approve once or deny a quick request; false when it was not answerable from here. */
  respond(approvalId: string, decision: WatchDecision): Promise<boolean>;
  /** Raise the main window on this agent, the way clicking its notification does. */
  focusAgent(sessionId: string, rootId: string): Promise<void>;
  close(): Promise<void>;
}

/**
 * Everything the Orchestrate mini window can reach, exposed as `window.b4mOrchestrateMini` by
 * preload/orchestrateMini.ts: the stage's snapshot and two actions, neither of which answers anything.
 * Pushed values are `unknown` on purpose: the page parses them (parseOrchestrateMiniPayload) on receipt.
 */
export interface OrchestrateMiniApi {
  getSnapshot(): Promise<unknown>;
  onSnapshot(listener: (payload: unknown) => void): () => void;
  /** Raise the main window on the decision this agent (or the root) waits on. */
  focus(agentId: string): Promise<void>;
  close(): Promise<void>;
}

export interface DesktopApi {
  studio: StudioApi;
  host: HostBridgeApi & HostConnectionsApi & HostInstallApi;
  library: LibraryApi;
  accountFiles: AccountFilesApi;
  dictation: DictationApi;
  bob: BobApi;
  productions: ProductionsApi & ProductionsEditingApi;
  productionDirect: ProductionDirectApi;
  getAppInfo(): Promise<AppInfo>;
  /** App-menu items (Cmd+N, Cmd+,) that act on the renderer's views. */
  appMenu: {
    onAction(listener: (action: AppMenuAction) => void): () => void;
    takePending(): Promise<AppMenuAction | null>;
  };
  reportRendererError(report: RendererErrorReport): Promise<void>;
  /** Data-only skins for the Orchestrate views; only validated values ever arrive here. */
  skins: {
    list(): Promise<SkinSummary[]>;
    onChanged(listener: (skins: SkinSummary[]) => void): () => void;
  };
  /** Data-only sound packs for the Orchestrate events; validated in main, like skins. */
  soundPacks: {
    list(): Promise<SoundPackSummary[]>;
    onChanged(listener: (packs: SoundPackSummary[]) => void): () => void;
  };
  setTheme(mode: 'light' | 'dark' | 'system', backgroundColor: string): Promise<void>;
  update: {
    getState(): Promise<UpdateState>;
    /**
     * Resolves when the check finishes, with whether it reached the feed. What the feed said
     * arrives on onStateChanged.
     */
    check(): Promise<UpdateCheckResult>;
    download(): Promise<void>;
    /** Hide the "update available" notice for this version only. Arrives back on onStateChanged. */
    dismiss(version: string): Promise<void>;
    /**
     * Restart into the new version. Without `force` this reports what is still running and
     * does nothing, so the renderer can put that to the user before anything is lost.
     */
    install(force: boolean): Promise<UpdateInstallResult>;
    onStateChanged(listener: (state: UpdateState) => void): () => void;
  };
  /** Settings > Loop runner. See shared/loopRunner.ts. */
  loopRunner: {
    getState(): Promise<LoopRunnerState>;
    setSettings(patch: Partial<LoopRunnerSettings>): Promise<LoopRunnerState>;
    setOpenAtLogin(on: boolean): Promise<LoopRunnerState>;
    approve(request: LoopApproveRequest): Promise<LoopApproveResult>;
    revoke(loopId: string): Promise<LoopRunnerState>;
    onStateChanged(listener: (state: LoopRunnerState) => void): () => void;
  };
  /** Desktop-owned loops. See shared/localLoops.ts. */
  localLoops: {
    list(): Promise<LocalLoopsResult<LocalLoopSummary[]>>;
    get(loopId: string): Promise<LocalLoopsResult<LocalLoopDetail>>;
    createLoop(request: CreateLocalLoopRequest): Promise<LocalLoopsResult<LocalLoopDetail>>;
    updateLoop(request: UpdateLocalLoopRequest): Promise<LocalLoopsResult<LocalLoopDetail>>;
    deleteLoop(loopId: string): Promise<LocalLoopsResult<LocalLoopSummary[]>>;
    setStatus(request: { id: string; status: 'live' | 'paused' }): Promise<LocalLoopsResult<LocalLoopDetail>>;
    runNow(loopId: string): Promise<LocalLoopsResult<LocalLoopDetail>>;
    createTicket(request: CreateLocalTicketRequest): Promise<LocalLoopsResult<LocalTicket>>;
    updateTicket(request: UpdateLocalTicketRequest): Promise<LocalLoopsResult<LocalTicket | null>>;
    answerEvent(request: AnswerLocalEventRequest): Promise<LocalLoopsResult<LocalLoopDetail>>;
    overrideDirective(request: OverrideLocalDirectiveRequest): Promise<LocalLoopsResult<LocalLoopDetail>>;
    getBudget(): Promise<LocalLoopsResult<{ dailyCredits: number | null }>>;
    enabled(): Promise<LocalLoopsResult<boolean>>;
    setBudget(dailyCredits: number | null): Promise<LocalLoopsResult<{ dailyCredits: number | null }>>;
    /** null: the owner cancelled. */
    pickFolder(): Promise<LocalLoopsResult<{ directory: string } | null>>;
    onChanged(listener: (change: { loopIds: string[] }) => void): () => void;
  };
  whatsNew: {
    getLaunchInfo(): Promise<WhatsNewLaunchInfo>;
    markSeen(version: string): Promise<void>;
  };
  /** The Models screen. `serverId` picks a saved model server; omitted means this computer. */
  models: {
    getStatus(serverId?: string): Promise<ModelRuntimeStatus>;
    listInstalled(serverId?: string): Promise<InstalledModelsResult>;
    search(request: HubSearchRequest): Promise<HubSearchResult>;
    getDetail(repo: string, serverId?: string): Promise<HubDetailResult>;
    listCurated(serverId?: string): Promise<CuratedList>;
    getCuratedPull(entryId: string, buildId: string, serverId?: string): Promise<CuratedPullResult>;
    /** Checks an installed curated build against its review again, after Ollama could not describe it. */
    checkCurated(entryId: string, buildId: string, serverId?: string): Promise<CuratedCheckResult>;
    /** Checks for a newer curated list now. */
    checkCuratedList(): Promise<void>;
    getCuratedSettings(): Promise<CuratedListSettings>;
    setCuratedEnabled(enabled: boolean): Promise<CuratedListSettings>;
    onCuratedChanged(listener: () => void): () => void;
    listPulls(): Promise<ModelPull[]>;
    pull(request: ModelPullRequest): Promise<ModelPullResult>;
    cancelPull(key: string): Promise<void>;
    resumePull(key: string): Promise<ModelPullResult>;
    dismissPull(key: string): Promise<void>;
    remove(name: string, serverId?: string): Promise<ModelRemoveResult>;
    /** The folder a pull would land in, and its free space on this computer. */
    getStoreLocation(serverId?: string): Promise<ModelStoreLocation>;
    /** Whether a `local:` chat model is loaded on its Ollama server now. */
    getLoadedState(modelId: string): Promise<LoadedModelState>;
    /** Whether a Hugging Face token is saved; the token itself never comes back to the renderer. */
    getHfToken(): Promise<HfTokenStatus>;
    /** Saves the token once Hugging Face accepts it. */
    setHfToken(token: string): Promise<HfTokenResult>;
    clearHfToken(): Promise<HfTokenResult>;
    onHfTokenChanged(listener: (status: HfTokenStatus) => void): () => void;
    onPullsChanged(listener: (pulls: ModelPull[]) => void): () => void;
    /** Called with the id of the server (`local` for this computer) whose models changed. */
    onInstalledChanged(listener: (serverId: string) => void): () => void;
  };
  /** Installed apps (main/apps): the install UI's data and actions; no app content reaches here. */
  installedApps: {
    list(): Promise<InstalledAppsSnapshot>;
    /** Re-read the install records from the server, then the list. */
    refresh(): Promise<InstalledAppsSnapshot>;
    open(appId: string): Promise<InstalledAppOpenResult>;
    uninstall(appId: string): Promise<InstalledAppUninstallResult>;
    onChanged(listener: (snapshot: InstalledAppsSnapshot) => void): () => void;
  };
  auth: {
    getState(): Promise<AuthState>;
    signIn(): Promise<void>;
    cancelSignIn(): Promise<void>;
    signOut(): Promise<void>;
    setEnvironment(selection: EnvironmentSelection): Promise<SetEnvironmentResult>;
    /** Re-run the identity round-trip after the user resolves a policy or MFA block. */
    retryIdentity(): Promise<void>;
    openAccountPage(page: AccountPage): Promise<void>;
    /** Subscribe to main's auth state pushes; returns the unsubscribe. */
    onStateChanged(listener: (state: AuthState) => void): () => void;
  };
  account: {
    /**
     * The signed-in account's credit balance, read fresh from the server each time.
     *
     * Pull rather than push, and deliberately no subscription: the balance changes when a turn
     * SPENDS, which is a moment the renderer already witnesses, so the one caller asks then.
     * A push channel would need main to watch a number only the server knows.
     */
    getCredits(): Promise<AccountCredits>;
    /**
     * The same read as `getCredits`, plus the plan the account is on. For the profile screen,
     * which states balance and plan together and would otherwise describe one account from two
     * round-trips taken at two different instants.
     */
    getProfile(): Promise<AccountProfile>;
    getBilling(): Promise<AccountBilling>;
    subscribePlan(priceId: string): Promise<SubscribePlanResult>;
    /** Resolves when the payment window closes, not as proof of payment. */
    purchaseCredits(packageId: string, acceptedTerms?: boolean): Promise<SubscribePlanResult>;
    sendFeedback(content: string): Promise<FeedbackSubmitResult>;
    /**
     * Who pays for credit-spending calls, and the accounts that could. `fresh` re-reads balances
     * and organizations; otherwise main answers from its last read.
     */
    getSelection(fresh?: boolean): Promise<AccountSelection>;
    /** Null is Personal. Rejects for an organization the user is not listed in. */
    selectPayer(organizationId: string | null): Promise<AccountSelection>;
    /** Any pick (this window's included), a fallback to Personal, or a sign-in or out; returns the unsubscribe. */
    onSelectionChanged(listener: (selection: AccountSelection) => void): () => void;
  };
  usage: {
    /**
     * The account's own spend over one trailing window.
     *
     * Asked when the profile screen opens, never on app start: these are aggregations over a
     * month of events, and nothing outside that screen draws them. Answers are held for a
     * short while in main - see UsageService - so `force` is what a Refresh needs to get past
     * the cache after a turn has just spent.
     */
    getHistory(window: UsageWindowId, force?: boolean): Promise<AccountUsageResult>;
    /**
     * Self-hosted model usage in the current conversation scope, signed in or not. Computed in
     * main from the sessions stored on this device; nothing is requested from any server.
     */
    getLocal(window: UsageWindowId, force?: boolean): Promise<LocalUsageResult>;
  };
  appearance: {
    /** Sent to analytics only when signed in to the hosted server; anything else records nothing. */
    recordAmbientGlowChoice(choice: AmbientGlowChoice): Promise<void>;
  };
  fleet: {
    getState(): Promise<FleetState>;
    /** Read Fleet's installer file again. Its key stays in main; the state never carries it. */
    refresh(): Promise<FleetState>;
    /** Off empties the unsent queue, and nothing is recorded until it is on again. */
    setConsent(consent: boolean): Promise<FleetState>;
    sendNow(): Promise<FleetState>;
    onStateChanged(listener: (state: FleetState) => void): () => void;
  };
  chat: {
    /**
     * A model server's listing finished, or a model's effort levels arrived, after the list was read; read it again
     * without forcing.
     */
    onModelsChanged(listener: () => void): () => void;
    /** The models Settings may pin the next-prompt hint to: small hosted ones, then local ones. */
    listSuggestionModels(): Promise<ChatModelCatalog>;
    /** How local models size their context window; see @shared/localContextSetting. */
    getLocalContext(): Promise<LocalContextSetting>;
    setLocalContext(setting: LocalContextSetting): Promise<LocalContextSetting>;
    /** Which local models each fixed size may not fit, by the memory estimate. */
    getLocalContextFit(): Promise<LocalContextFit>;
    /** The local image server for Direct key frames, or null when unset. */
    getLocalImageEndpoint(): Promise<string | null>;
    /** Empty clears it; a refused URL keeps the old one and says why in `error`. */
    setLocalImageEndpoint(endpoint: string): Promise<LocalImageEndpointResult>;
    /** Where a suggested session starts; see @shared/spawnLocation. */
    getSpawnLocation(): Promise<SpawnLocation>;
    setSpawnLocation(location: SpawnLocation): Promise<SpawnLocation>;
    onSpawnLocation(listener: (location: SpawnLocation) => void): () => void;
    /** The generation tools a Chat turn on `model` would be offered now; empty when signed out, local or unsupported. */
    listCreationTools(model: string): Promise<CreationTool[]>;
    /** Device-local only: moves a conversation whose model is not installed to the pick a send would use. */
    settleLocalModel(sessionId: string): Promise<{ session: ChatSessionSummary; notice?: string } | null>;
    /** How many times a productive turn is carried on past its budget; 0 always stops. */
    getTurnExtensions(): Promise<number>;
    /** Answers with what was saved: anything out of range lands as the default. */
    setTurnExtensions(extensions: number): Promise<number>;
    /** Whether shell commands run in the sandbox, and whether this machine has it. */
    getShellSandbox(): Promise<ShellSandboxSetting>;
    /** Answers with what was saved. */
    /** `null` clears the choice, so the sandbox follows the approval mode again. */
    setShellSandbox(enabled: boolean | null): Promise<ShellSandboxSetting>;
    /** The sandbox network allowlist additions and the `sandboxNetwork` preference. */
    getSandboxNetwork(): Promise<SandboxNetworkSettings>;
    /** `null` returns the preference to the build's default. */
    setSandboxNetwork(enabled: boolean | null): Promise<SandboxNetworkSettings>;
    /** Rejects with the reason when the host is not a valid name. `project` is required for the project list. */
    addSandboxHost(scope: SandboxNetworkListScope, host: string, project?: string): Promise<SandboxNetworkSettings>;
    removeSandboxHost(scope: SandboxNetworkListScope, host: string, project?: string): Promise<SandboxNetworkSettings>;
    /**
     * Adds a host the sandbox proxy refused during `callId` to that chat's project list. Rejects unless the stored
     * call recorded the host as refused and the chat has a project.
     */
    allowRefusedHost(sessionId: string, callId: string, host: string): Promise<SandboxNetworkSettings>;
    /** A device-side model's defaults from the Models screen; `{}` when none are set, null for an id that is not one. */
    getModelSettings(modelId: string): Promise<ModelSettings | null>;
    /** Values the settings file holds for this model that this version keeps but does not use. Null for an id that is not one. */
    getUnsupportedModelSettings(modelId: string): Promise<UnsupportedModelSetting[] | null>;
    /** Replace a device-side model's defaults; `{}` clears them. Null when the id or set is not valid. */
    setModelSettings(modelId: string, settings: ModelSettings): Promise<ModelSettings | null>;
    /**
     * The load-time options a device-side model takes, its context sizes rated for `draftTokens` (undefined: the
     * model's own draft count). Null for an id that is not one.
     */
    getModelLoadOffer(modelId: string, draftTokens?: number): Promise<ModelLoadOffer | null>;
    /** Override the sidebar's orchestrator label ('auto' clears it). Null when the session is gone. */
    setSessionOrchestratorLabel(sessionId: string, label: OrchestratorLabel): Promise<ChatSessionSummary | null>;
    /** `budgetCredits` caps the run Orchestrate starts; only read when it turns on. */
    setSessionOrchestrate(
      sessionId: string,
      orchestrate: boolean,
      budgetCredits?: number
    ): Promise<ChatSessionSummary | null>;
    /** Set or raise the credit budget of the session's orchestration run; a raise resumes a paused run. */
    raiseRunBudget(sessionId: string, budgetCredits: number): Promise<RaiseRunBudgetResult>;
    getRolePolicy(): Promise<RolePolicy>;
    setRolePolicy(policy: RolePolicy): Promise<RolePolicy>;
    /**
     * Asks this machine's user, in a native dialog, the question session/setArchived answered
     * with; null when they cancel. Local only, whichever host the session lives on.
     */
    confirmArchive(question: ArchiveQuestion): Promise<ArchiveAnswer | null>;
    /** Save a conversation in `format` to a path picked in a save dialog. Rejects on a write failure. */
    exportSession(sessionId: string, format: ChatSessionExportFormat): Promise<ChatSessionExportResult>;
    /** Save one assistant reply, with its Sources block, as Markdown or Word picked in a save dialog. */
    exportReply(sessionId: string, messageId: string): Promise<ChatReplyExportResult>;
    /** Show a file `exportSession` or `exportReply` just saved in the OS file manager. Rejects for any other path. */
    revealExport(path: string): Promise<void>;
    /** The conversation as Markdown, the same text the Markdown export saves. */
    sessionMarkdown(sessionId: string): Promise<string>;
    /** Export this account's local conversations, their files, and project memories into a selected folder. */
    exportLocalData(): Promise<ChatSessionExportResult>;
    listSessions(): Promise<ChatSessionSummary[]>;
    /** Start a Chat session: no project, the mode everything before this was. */
    createSession(request?: CreateSessionRequest): Promise<CreatedSession>;
    /** The user left a temporary chat: it is hidden and waits to be deleted. False when it is not a temporary chat. */
    leaveTemporarySession(sessionId: string): Promise<boolean>;
    /** Undo a leave; true when the chat was still there to keep. */
    undoTemporaryLeave(sessionId: string): Promise<boolean>;
    /** The Undo window closed: delete the chat. A no-op once it was undone. */
    commitTemporaryDeletion(sessionId: string): Promise<void>;
    /**
     * Copy a synced web chat into a new local conversation, leaving the synced one as it is.
     * `attachmentIds`: the refused send's files, copied into the new conversation.
     */
    continueAsLocalCopy(sessionId: string, attachmentIds?: readonly string[]): Promise<ContinueAsLocalCopyResult>;
    /**
     * Ground a Code session that already exists: its first directory, or a different directory,
     * branch or workspace choice. Refused while the session is busy - see UpdateProjectResult.
     */
    updateProject(request: UpdateProjectRequest): Promise<UpdateProjectResult>;
    /** Open the OS folder picker for a project root. Null when the user cancels. */
    pickProjectDirectory(): Promise<string | null>;
    /** Local hints for which place a first launch opens on; see shared/launchSignals.ts. */
    launchSignals(): Promise<LaunchSignals>;
    /**
     * What this Code session's working directory has changed against its base branch, for the
     * changes bar above the composer. Null when there is nothing to show or git cannot answer.
     */
    workspaceChanges(sessionId: string): Promise<WorkspaceChanges | null>;
    /**
     * Share one more folder with this conversation: `path` when given (`/add-dir <path>`), the
     * folder picker otherwise. Allowed at any point in the session, a running turn included.
     */
    addContextDirectory(sessionId: string, path?: string): Promise<ShareDirectoryResult>;
    removeContextDirectory(sessionId: string, directory: string): Promise<ChatSessionSummary | null>;
    /** `alsoDeleting` are nested sessions deleted with it, which then do not hold its worktree. */
    inspectWorktreeRemoval(sessionId: string, alsoDeleting?: string[]): Promise<SessionWorktreeRemoval | null>;
    /** Checkouts under the repository's app worktree root, with the conversation that owns each. */
    listWorktrees(directory: string): Promise<AppWorktree[]>;
    /** Removes the named orphan checkouts, or every safe one when `paths` is omitted. */
    removeWorktrees(directory: string, paths?: string[]): Promise<WorktreeSweepItem[]>;
    /** Reveals a currently listed worktree in the file manager; false when it is not listed. */
    revealWorktree(directory: string, path: string): Promise<boolean>;
    /** Reveals a local session's working folder in the file manager; false when it has none on disk. */
    revealSessionFolder(sessionId: string): Promise<boolean>;
    /**
     * Guess the message the user is most likely to send next, for the composer to draw greyed
     * out in its empty input. Null when there is nothing worth offering, which includes every
     * failure - this never reports one.
     *
     * Pulled per settled turn by the window that has the conversation open, so the cost falls
     * only where the hint can actually be shown. Calling it is what turns the feature on;
     * whether to call is the renderer's decision (see promptSuggestions.ts).
     *
     * The result is a DRAFT for the input box. Nothing on this channel can send a message.
     * `model` is the Settings pick; null or omitted is automatic.
     */
    suggestNextPrompt(sessionId: string, model?: string | null): Promise<string | null>;
    /** The settled spend of the orchestration rooted at this session, for its job summary. */
    getRunSpend(rootSessionId: string): Promise<RunSpend>;
    /**
     * Messages from other conversations waiting for this one's user to let them in. Read on
     * open; changes arrive as the 'held-relays' stream event carrying the whole list.
     */
    getHeldRelays(sessionId: string): Promise<ChatHeldRelay[]>;
    /** Let a held message in (it runs like any relay) or decline it (its sender is told). */
    resolveHeldRelay(sessionId: string, heldId: string, deliver: boolean): Promise<void>;
    /**
     * Start a pending spawn suggestion with the user's edits; allowed while a reply is running.
     * Suggestions arrive with the session itself, and changes as the 'spawn-suggestions' stream
     * event carrying the whole list.
     */
    startSpawnSuggestion(request: StartSpawnSuggestionRequest): Promise<SpawnSuggestionResult>;
    dismissSpawnSuggestion(sessionId: string, suggestionId: string): Promise<SpawnSuggestionResult>;
    /**
     * Start a child conversation of `sessionId` about a passage the user highlighted, opening with
     * that passage and an excerpt of the parent. Runs no turn: the user asks there.
     */
    startSideChat(request: StartSideChatRequest): Promise<StartSideChatResult>;
    /**
     * Opens the OS file picker and sends what is chosen to the session's draft on `hostId`; empty
     * if the user cancels. `batchId` is the caller's, naming the batch in its progress and cancel.
     */
    pickAttachments(hostId: string, sessionId: string, batchId: string): Promise<AttachmentUploadResult>;
    /**
     * Sends dropped or pasted files to the session's draft on `hostId` (see AttachmentUploader);
     * resolves once every file is attached, refused, failed or cancelled.
     */
    addAttachments(
      hostId: string,
      sessionId: string,
      inputs: ChatAttachmentInput[],
      batchId: string
    ): Promise<AttachmentUploadResult>;
    /** Stops file `fileIndex` of a batch, or all of it not yet sent; what was attached stays. */
    cancelAttachmentUpload(batchId: string, fileIndex?: number): Promise<void>;
    /** This window's batches as they go; see AttachmentUploadProgress. */
    onAttachmentUploadProgress(listener: (progress: AttachmentUploadProgress) => void): () => void;
    /** One image context menu item, run in main against a ref main resolves itself. Never rejects. */
    imageAction(image: ChatImageRef, action: ChatImageAction): Promise<ChatImageActionResult>;
    /**
     * For each path a reply names, its absolute path when it exists inside this session's shared
     * folders, else null. Same order as `paths`; an over-long or malformed list answers empty.
     */
    checkFilePaths(sessionId: string, paths: string[]): Promise<(string | null)[]>;
    /** Open a path a reply names in its default app, or reveal it when it would run. Never rejects. */
    openFilePath(sessionId: string, path: string): Promise<ChatFilePathOpenResult>;
    /** Read a path a reply names for the Files pane, under the same checks as opening it. Never rejects. */
    readFilePath(sessionId: string, path: string): Promise<ChatFileView>;
    /** Copy or reveal a path a reply names, under the same checks as opening it. Never rejects. */
    filePathAction(sessionId: string, path: string, action: ChatFilePathAction): Promise<ChatFilePathActionResult>;
    /**
     * One page of this account's artifacts, from every client, narrowed by the query.
     *
     * Read from the SERVER, not from the local session files, so it spans machines and shows
     * whatever the current body is. Never rejects: an offline or signed-out read comes back as
     * `error` on the result, which the place renders (see ChatArtifactLibrary).
     */
    listArtifacts(query?: ChatArtifactListQuery): Promise<ChatArtifactLibrary>;
    /** How many artifacts the account has per origin and per type. Never rejects. */
    artifactCounts(query?: ChatArtifactCountsQuery): Promise<ChatArtifactCounts>;
    /** One artifact's body, fetched when the user opens its row. Never rejects. */
    readArtifact(artifactId: string): Promise<ChatArtifactContent>;
    /** Every stored version of one artifact, newest first. Never rejects. */
    listArtifactVersions(artifactId: string): Promise<ChatArtifactVersions>;
    /** One stored version's body. Never rejects. */
    readArtifactVersion(artifactId: string, version: number): Promise<ChatArtifactVersionContent>;
    /** The live page's thumbnail as a data: URL, or null when there is none to draw. Never rejects. */
    readArtifactThumbnail(artifactId: string): Promise<string | null>;
    /**
     * Publish an artifact so other people can open it, at the visibility named in the request.
     *
     * Outward-facing, and therefore ONLY ever called from an explicit user action: the renderer
     * invokes this from the publish button and from nowhere else. No tool, no model output and
     * no automatic path reaches it - a reply that asks for a publish produces text and nothing
     * more. Never rejects; a refusal comes back as a state the card renders.
     */
    publishArtifact(request: ChatArtifactPublishRequest): Promise<ChatArtifactPublish>;
    /**
     * Whether this artifact already has a publication, read when the user looks at it.
     *
     * One request per artifact, so it is deliberately not part of listArtifacts: a library of
     * hundreds of rows would otherwise be hundreds of queries to draw a list. Null means the
     * artifact has never been published.
     */
    readArtifactPublishState(artifactId: string): Promise<ChatArtifactPublish | null>;
    /** Retitle a library artifact (`PUT /api/artifacts/:id`). Never rejects. */
    renameArtifact(artifactId: string, title: string): Promise<ChatArtifactActionResult>;
    /**
     * Change who can open a live page in place (`PATCH /api/publish/artifacts/:publicId`), so its
     * link and any older page stay consistent. Never rejects.
     */
    setArtifactAccess(change: ChatArtifactAccessChange): Promise<ChatArtifactActionResult>;
    /**
     * Soft-delete a library artifact. With `unpublish`, the server also takes down its live pages.
     * Never rejects.
     */
    deleteArtifact(artifactId: string, unpublish: boolean): Promise<ChatArtifactActionResult>;
    /**
     * Take down EVERY live page published from the artifact, in one request
     * (`DELETE /api/publish/artifacts?sourceArtifactId=`), however many there are. Never rejects.
     */
    unpublishArtifact(artifactId: string): Promise<ChatArtifactUnpublishResult>;
    /** Save the artifact's current body to a file the user picks in a save dialog. Never rejects. */
    downloadArtifact(artifactId: string): Promise<ChatArtifactDownloadResult>;
    /** Which publish step is in flight, so a large bundle is not a frozen card. */
    onArtifactPublishProgress(listener: (progress: ChatArtifactPublishProgress) => void): () => void;
    /**
     * The conversation's video jobs, oldest first. Asking also resumes polling for any that are
     * unfinished, which is how a job outlives a restart: it picks up when its card is next shown.
     */
    listVideoJobs(sessionId: string): Promise<ChatVideoJob[]>;
    /** Ask the server to cancel; the job's next state arrives as a 'video-job' event. */
    cancelVideoJob(sessionId: string, jobId: string): Promise<void>;
    /** Look again at a job polling gave up on. */
    recheckVideoJob(sessionId: string, jobId: string): Promise<void>;
    /** Open the downloaded clip in the system's default player. */
    openVideo(sessionId: string, jobId: string): Promise<void>;
    /** Save the downloaded clip where the user picks. False when they cancel. */
    saveVideo(sessionId: string, jobId: string): Promise<boolean>;
    /** Copy a freshly signed server link to the clipboard; it expires, so the result says when. */
    copyVideoLink(sessionId: string, jobId: string): Promise<ChatVideoLinkResult>;
    /**
     * The skills this conversation can run as `/name`, for the composer picker. Scoped to the
     * session or draft: a Chat one gets the user's own, a Code one also gets its project's once
     * that project is trusted.
     */
    listSkills(scope: SkillsScope): Promise<SkillsState>;
    /**
     * Trust (or untrust) this session's or draft's project to contribute its `.claude/skills/`.
     * Called from the picker's prompt in response to a click, and from nowhere else - see
     * IPC_CHANNELS. Returns the state the picker should now draw.
     */
    setProjectSkillsTrusted(
      scope: SkillsScope,
      trusted: boolean,
      expectedProjectDirectory: string
    ): Promise<SkillsState>;
  };
  /**
   * The Skill Market, read through main (SkillMarket.ts). Nothing here rejects: a signed-out or
   * failed call comes back as `error` (or `ok: false`) on the result, which the panel renders.
   */
  skillMarket: {
    /** One page of listings, 1-based, with the web's filters. */
    browse(filters: SkillMarketFilters, page: number): Promise<SkillMarketPage>;
    recommended(): Promise<SkillMarketPage>;
    /** A listing's detail, with an update offer when the user's imported copy is behind. */
    listing(ref: SkillMarketListingRef): Promise<SkillMarketDetailResult>;
    /**
     * Import a listing, or update an imported copy in place. On success the next skills read
     * (picker, Customize, a turn) sees it without waiting for the account-skill cache.
     */
    importListing(request: SkillMarketImportRequest): Promise<SkillMarketImportResult>;
    /** The account's market imports, and which have a newer approved version. */
    imports(): Promise<SkillMarketImportsResult>;
    /** Open a market page on the web. False when there was nothing valid to open. */
    openOnWeb(target: SkillMarketWebTarget): Promise<boolean>;
    /**
     * Publishing. Main reads only a skill Customize listed for this session, or what the user
     * picks in the native dialog. Every write runs only from an explicit click, never from chat.
     */
    readLocalSkill(ref: SkillLocalRef): Promise<SkillUploadPreview>;
    pickUploadSource(): Promise<SkillUploadPreview>;
    /** `create` answers `name_taken` rather than overwrite; `update` replaces `targetSkillId`. */
    saveSkill(request: SkillSaveRequest): Promise<SkillSaveResult>;
    organizations(): Promise<SkillMarketOrgsResult>;
    publish(request: SkillPublishRequest): Promise<SkillSubmitResult>;
    /** Writes `fields` to the listing's source skill (when given), then submits a version of it. */
    submitVersion(request: SkillSubmitVersionRequest): Promise<SkillSubmitResult>;
    mine(): Promise<SkillMyListingsResult>;
    withdraw(listingId: string): Promise<SkillActionResult>;
    /** Copies an unlisted listing's share link; main builds it so the token stays there. */
    copyShareLink(listingId: string): Promise<SkillActionResult>;
    /** Opens an exported file's source link. False when the link is not openable. */
    openSource(url: string): Promise<boolean>;
  };
  /**
   * The agent's browser, as something the user can watch.
   *
   * The page takes the user's own clicks and keystrokes directly, and the agent drives it
   * through its tools in main. What is here is the url bar: the one part of driving the page
   * that the user cannot do by clicking on it, because the page has no chrome of its own.
   */
  /**
   * The 3D model pane's bridge to main. Each conversation has its own open model, so every call
   * names the session it is about, and every event says which session it came from.
   */
  model: {
    getState(sessionId: string): Promise<ModelViewState>;
    /** Opens a picked .glb/.stl/.model.js; resolves to the new state, or null when cancelled. */
    openDialog(sessionId: string): Promise<ModelViewState | null>;
    close(sessionId: string): Promise<void>;
    readAsset(sessionId: string): Promise<Uint8Array | null>;
    reportBuild(sessionId: string, report: ModelBuildReport): Promise<void>;
    writeGlb(sessionId: string, request: { generation: number; bytes: Uint8Array }): Promise<string | null>;
    /** False when the value could not be written back to the file. */
    setParam(sessionId: string, request: { key: string; value: number }): Promise<boolean>;
    /** Resolves to the saved path, or null when cancelled. */
    saveExport(sessionId: string, request: { format: ModelExportFormat; bytes: Uint8Array }): Promise<string | null>;
    /**
     * Marks a turntable recording as running or done. While one runs the window keeps full-rate timers
     * in the background, since the clip's frame times are wall-clock times.
     */
    setRecording(active: boolean): Promise<void>;
    captureResult(result: { id: string; bytes?: Uint8Array; error?: string }): void;
    onState(listener: (update: ModelStateUpdate) => void): () => void;
    onCaptureRequest(listener: (request: ModelCaptureRequestEvent) => void): () => void;
    /** Oldest first, with thumbnails. */
    listVersions(sessionId: string): Promise<ModelVersionEntry[]>;
    /** Keeps the good build of `generation`; null when nothing new was kept. */
    /** Whether this window should render a thumbnail and keep `generation` (main may already have it). */
    wantsVersion(sessionId: string, generation: number): Promise<boolean>;
    recordVersion(sessionId: string, request: ModelVersionRecordRequest): Promise<ModelVersion | null>;
    /** Writes the version back to its file and opens it; the rebuild is kept as a new version. */
    restoreVersion(sessionId: string, number: number): Promise<ModelVersion>;
    onVersions(listener: (update: ModelVersionsUpdate) => void): () => void;
  };
  /** The live iOS Simulator view; `available` is false off macOS. */
  simulator: {
    getState(): Promise<SimulatorViewState>;
    listDevices(): Promise<SimulatorViewDevice[]>;
    /** Rejects with the setup problem and its fix when the device cannot be shown. */
    attach(udid: string): Promise<SimulatorViewState>;
    detach(): Promise<void>;
    input(input: SimulatorPaneInput): Promise<void>;
    onState(listener: (state: SimulatorViewState) => void): () => void;
    onFrame(listener: (frame: SimulatorFrame) => void): () => void;
  };
  artifacts: {
    /**
     * Compile a React or recharts artifact into the document its sandboxed frame shows. The same
     * content is compiled once. Never rejects: what stopped it comes back as the failure's kind.
     */
    compile(request: ArtifactCompileRequest): Promise<ArtifactCompileResult>;
  };
  browser: {
    /** Draw this conversation's page at these bounds, or nothing. Returns what the bar draws. */
    setPane(request: BrowserPaneRequest): Promise<BrowserPaneState>;
    /**
     * The page held off screen since the last null-bounds report, as an image data URL, or null
     * when nothing is held or it painted nothing.
     */
    freezeFrame(request: BrowserFreezeFrameRequest): Promise<string | null>;
    /** Open a url the user typed. Rejects with a reason for a scheme that is refused. */
    navigate(request: BrowserNavigateRequest): Promise<BrowserPaneState>;
    /** Open an HTML artifact full-size; in a new tab when the active one is showing a page. */
    openArtifact(request: BrowserOpenArtifactRequest): Promise<BrowserPaneState>;
    go(request: BrowserGoRequest): Promise<BrowserPaneState>;
    tab(request: BrowserTabRequest): Promise<BrowserPaneState>;
    /** Subscribe to page state; returns the unsubscribe. */
    onPageState(listener: (event: BrowserPageStateEvent) => void): () => void;
    /**
     * The user's own Chrome cookies, for sites they name.
     *
     * Reached from the pane's menu and from nowhere else. Nothing here is a tool, and nothing
     * that crosses it carries a cookie value or a cookie name - see @shared/browserCookies.
     */
    cookies: {
      getState(sessionId: string): Promise<BrowserCookieState>;
      setRetention(retention: CookieRetention): Promise<void>;
      listProfiles(sessionId: string): Promise<ChromeProfilesResult>;
      /** The sites one profile has cookies for. Decrypts nothing; the Keychain is untouched. */
      listHosts(sessionId: string, profileDir: string): Promise<ChromeHostsResult>;
      /** Prompts the Keychain. Only `hosts` are read, and only they go into the jar. */
      import(profile: BrowserCookieProfile, request: CookieImportRequest): Promise<CookieImportResult>;
      forget(profile: BrowserCookieProfile, host: string): Promise<CookieImportState>;
      /** Signs the browser out of everything, imported or not. */
      clear(profile: BrowserCookieProfile): Promise<CookieImportState>;
      onChanged(listener: () => void): () => void;
    };
  };
  files: {
    /**
     * The absolute path of a dropped File, or '' when it has none (dragged out of a web page,
     * or a clipboard item). Lives in preload because Electron's webUtils is only reachable
     * there; it reads nothing, it only names what the user already dropped.
     */
    pathFor(file: File): string;
  };
  /**
   * The user's MCP servers. Configs travel renderer -> main WITH their secrets (that is where
   * the user types them) and come back without: an McpServersState names a server's env
   * variables and headers and never carries a value. See @shared/mcp.
   */
  mcp: {
    getServers(): Promise<McpServersState>;
    addServer(input: McpServerInput): Promise<McpMutationResult>;
    updateServer(id: string, input: McpServerInput): Promise<McpMutationResult>;
    removeServer(id: string): Promise<McpServersState>;
    setServerEnabled(id: string, enabled: boolean): Promise<McpServersState>;
    /** Drop a connection and dial again, for a server the user has just fixed. */
    reconnectServer(id: string): Promise<McpServersState>;
    /** Subscribe to connection-state pushes; returns the unsubscribe. */
    onChanged(listener: (state: McpServersState) => void): () => void;
  };
  /**
   * Model servers on other machines, "This computer" first. A credential travels renderer -> main
   * on probe, add and update, and never back: a view names only its kind. See @shared/modelServers.
   */
  modelServers: {
    list(): Promise<ModelServerView[]>;
    probe(input: ModelServerProbeInput): Promise<ModelServerProbeResult>;
    add(input: ModelServerAddInput): Promise<ModelServerMutationResult>;
    update(id: string, input: ModelServerUpdateInput): Promise<ModelServerMutationResult>;
    remove(id: string): Promise<ModelServerMutationResult>;
    /** Rechecks one server, or all of them when `id` is omitted. */
    check(id?: string): Promise<ModelServerView[]>;
    /** This computer's hardware as probed, before entered specs; null when the probe failed. */
    probedHardware(): Promise<MachineView | null>;
    /** Starts, stops or restarts the server Desktop runs at a server's address on this computer. */
    launch(id: string, action: ModelServerLaunchAction): Promise<ModelServerMutationResult>;
    onChanged(listener: (servers: ModelServerView[]) => void): () => void;
  };
  /** User-made sidebar sections; see @shared/sidebarSections. */
  sidebar: {
    getSections(): Promise<SidebarSectionsState>;
    /** Makes a section and, when given a session, moves it in. A blank name changes nothing. */
    createSection(name: string, sessionId?: string): Promise<SidebarSectionsState>;
    renameSection(sectionId: string, name: string): Promise<SidebarSectionsState>;
    /** Deletes the section only; its sessions go back to the default groups. */
    deleteSection(sectionId: string): Promise<SidebarSectionsState>;
    /** Null takes the session out of its section. */
    moveSession(sessionId: string, sectionId: string | null): Promise<SidebarSectionsState>;
  };
  /** Unsent composer text per conversation; see @shared/composerDrafts. */
  composerDrafts: {
    list(): Promise<ComposerDrafts>;
    /** Blank text clears the conversation's draft. Unknown conversations are ignored. */
    save(sessionId: string, text: string): Promise<void>;
  };
  tools: {
    getAccess(): Promise<ToolAccessState>;
    /** Opens the OS folder picker. Resolves unchanged if the user cancels. */
    grantAccess(): Promise<ToolAccessState>;
    revokeAccess(root: string): Promise<ToolAccessState>;
  };
  permissions: {
    getState(): Promise<PermissionsState>;
    /** Replaces one scope's lists. Refused, with the reason, when any rule does not parse. */
    setRules(scope: PermissionScope, lists: PermissionRuleLists): Promise<PermissionMutationResult>;
    setSharing(share: boolean): Promise<PermissionsState>;
    /** Stops remembering one launch, so its next run asks again. */
    forgetLaunch(launch: RememberedLaunch): Promise<PermissionsState>;
    /**
     * Saves a Markdown digest of the local approval log where the user picks (see approvalSummary.ts).
     * False when the save dialog was cancelled.
     */
    exportApprovalSummary(): Promise<boolean>;
    /** The approval log export the dialog previews: allow-listed fields only, built in main (see buildApprovalLogExport.ts). */
    previewApprovalLogExport(options: ApprovalLogExportOptions): Promise<ApprovalLogExportPreview>;
    /** Saves the same export where the user picks; `saved` is false when the save dialog was cancelled. */
    saveApprovalLogExport(options: ApprovalLogExportOptions): Promise<ApprovalLogExportSaveResult>;
  };
  capabilities: {
    getState(): Promise<CapabilityLedgerState>;
    revoke(grantId: string): Promise<CapabilityLedgerState>;
  };
  claudeImport: {
    getState(): Promise<ClaudeImportState>;
    setCodeSettings(patch: {
      enabled?: boolean;
      includeSubagents?: boolean;
      projects?: 'all' | string[];
    }): Promise<ClaudeImportState>;
    /** Opens a folder picker in main; `reset` goes back to the default folder instead. */
    pickCodeFolder(reset: boolean): Promise<ClaudeImportState>;
    syncCode(): Promise<ClaudeImportState>;
    /** Opens a file picker in main for an export .zip or conversations.json. */
    importChatExport(): Promise<ClaudeImportResult>;
    /** Opens a folder picker in main; `clear` stops watching instead. */
    setWatchFolder(clear: boolean): Promise<ClaudeImportState>;
    setWebSettings(patch: { enabled?: boolean }): Promise<ClaudeImportState>;
    syncWeb(): Promise<ClaudeImportState>;
    /** Hides a sidebar sync hint for the signed-in account, for good. */
    dismissHint(id: SyncHintId): Promise<ClaudeImportState>;
    remove(kind: ClaudeImportKind): Promise<ClaudeRemoveResult>;
    onStateChanged(listener: (state: ClaudeImportState) => void): () => void;
    onSessionsChanged(listener: () => void): () => void;
    /** Which chat this window shows (null for none), so a synced web chat is followed live. */
    watchWebChat(sessionId: string | null): Promise<void>;
    /**
     * Fetches the files and media of one mirrored web message that are not local yet; see
     * main/claudeImport/webParts. An item that failed lately waits out a backoff unless `retry`.
     */
    resolveWebParts(
      sessionId: string,
      messageId: string,
      retry?: boolean
    ): Promise<import('./chat').ChatWebPartsResult>;
    /** Opens an attached or generated web file in the default browser; false when it could not be signed. */
    openWebPart(sessionId: string, messageId: string, ref: string): Promise<boolean>;
    onSessionUpdated(listener: (sessionId: string) => void): () => void;
  };
  pullRequests: {
    /**
     * Say which conversation this window shows (null for none). Answers with its bar, or null
     * when it has no PR; a read starts in main when the one in hand is missing or stale.
     */
    watch(sessionId: string | null): Promise<PrBarState | null>;
    /** Read a selected agent's bar without replacing the conversation's watch. */
    getState(sessionId: string): Promise<PrBarState | null>;
    /** Bind a pasted PR URL to the conversation. */
    bind(sessionId: string, url: string): Promise<PrActionResult>;
    dismiss(sessionId: string): Promise<PrActionResult>;
    refresh(sessionId: string): Promise<void>;
    /**
     * Switch one automation on or off for this conversation's PR. Each is consent for THAT PR
     * only; see PrBinding.
     */
    setOption(sessionId: string, option: PrOption, enabled: boolean): Promise<PrActionResult>;
    getAutoFixAttempts(): Promise<number>;
    /** Answers with what was saved: anything out of range lands as the default. */
    setAutoFixAttempts(attempts: number): Promise<number>;
    getAutomationDefaults(): Promise<PrAutomationDefaults>;
    /** Answers with every default as saved. */
    setAutomationDefault(option: PrDefaultKey, enabled: boolean): Promise<PrAutomationDefaults>;
    onStateChanged(listener: (state: PrBarState) => void): () => void;
    /** Every conversation's PR icon for the sidebar, from what main already knows. */
    getSummaries(): Promise<PrSummaryEvent[]>;
    onSummaryChanged(listener: (event: PrSummaryEvent) => void): () => void;
    /** Every review sub-session's record (see shared/reviewStatus), from what main already knows. */
    getReviews(): Promise<ReviewRecordEvent[]>;
    onReviewChanged(listener: (event: ReviewRecordEvent) => void): () => void;
  };
  /**
   * The user's own terminals. Reached from the terminal panel and from nowhere else; the agent
   * has no tool on this surface. See @shared/terminal.
   */
  terminal: {
    list(sessionId: string): Promise<TerminalInfo[]>;
    /** Spawns the conversation's login shell in its working directory, or home with none. */
    create(request: TerminalCreateRequest): Promise<TerminalCreateResult>;
    /** Start receiving one terminal's output; answers with what it already printed. */
    attach(terminalId: string): Promise<TerminalAttachment | null>;
    detach(terminalId: string): void;
    write(terminalId: string, data: string): void;
    resize(terminalId: string, cols: number, rows: number): void;
    /** A fresh shell in the same tab; the old one is ended first. */
    restart(terminalId: string): Promise<TerminalInfo | null>;
    /** Ends the shell and drops the tab. */
    close(terminalId: string): Promise<void>;
    onData(listener: (event: TerminalDataEvent) => void): () => void;
    onChanged(listener: (event: TerminalsChangedEvent) => void): () => void;
  };
  shell: {
    /**
     * Hand a link to the user's real browser. Used by links in a reply, which must never be
     * followed in this window - see the `a` renderer in ReplyMarkdown.
     *
     * The url is untrusted: it comes out of model output. Main refuses anything that is not
     * http, https or mailto, so this resolves either way and the caller cannot tell whether
     * the link was opened. Nothing about a link in a reply needs to know.
     */
    openExternal(url: string): Promise<void>;
  };
  /** The signed-in account's Bike4Mind projects, for the Chat sidebar. */
  webProjects: {
    getState(): Promise<WebProjectsState>;
    /** Lists the projects again, e.g. after "Try again". */
    refresh(): Promise<WebProjectsState>;
    /** Creates a project, with the chat in it when `sessionId` is set; the new project's id, or null. */
    create(request: CreateWebProjectRequest): Promise<string | null>;
    /** Adds a web chat to a project; false when it is not a web chat or the server refused. */
    add(request: WebProjectMembershipRequest): Promise<boolean>;
    remove(request: WebProjectMembershipRequest): Promise<boolean>;
    /** Opens the project's page on Bike4Mind web in the default browser. */
    openOnWeb(projectId: string): Promise<void>;
    onStateChanged(listener: (state: WebProjectsState) => void): () => void;
  };
  /** Shares a web chat's notebook; each call names the Desktop session, and main finds the notebook. */
  chatShare: {
    /** Ownership and the organization's sharing policy hint, read when the dialog opens. */
    getInfo(sessionId: string): Promise<ChatShareInfo>;
    /** A new share link with read and share permissions; the server returns it only this once. */
    createLink(sessionId: string): Promise<ChatShareLinkResult>;
    /** Emails each recipient (an email or username) a link to the chat. */
    invite(request: ChatShareInviteRequest): Promise<ChatShareInviteResult>;
    /** Owner only: every link and unaccepted invite stops working. */
    turnOffLinks(sessionId: string): Promise<ChatShareTurnOffResult>;
    /** Opens the notebook on Bike4Mind web, where its people and roles are managed. */
    openOnWeb(sessionId: string): Promise<void>;
  };
  /** OS notices for sessions that need the user while the app is not focused. */
  attention: {
    /** Opens the signed-in environment's web app in the default browser. */
    openServerSessions(): Promise<void>;
    /**
     * Of `sessionIds`, the ones this window may announce. Every open window sees the same entry into
     * needs-action, so main hands each entry to the first window that asks and the rest get nothing.
     */
    claim(sessionIds: string[]): Promise<string[]>;
    /** Main shows it only while no app window is focused, so the caller need not check. */
    notify(notice: AttentionNotice): Promise<void>;
    /** Sessions waiting on the user, as the macOS dock badge; 0 clears it. A no-op elsewhere. */
    setBadgeCount(count: number): Promise<void>;
    onOpen(listener: (event: AttentionOpenEvent) => void): () => void;
    /**
     * The notice clicked while every window was closed, which reopened this one; null if none. Taken
     * once: a later call returns null. Pulled rather than pushed, since the push would land before
     * the renderer is listening.
     */
    takePendingOpen(): Promise<AttentionOpenEvent | null>;
    /** Whether plain sessions alert too, or only orchestrations and their agents. */
    getNotifyScope(): Promise<NotifyScope>;
    /** Resolves to the scope main now holds; an invalid value leaves it unchanged. */
    setNotifyScope(scope: NotifyScope): Promise<NotifyScope>;
    onNotifyScope(listener: (scope: NotifyScope) => void): () => void;
  };
  /** The menu-bar item's setting; the mini Tavern's bounds and visibility are main's to keep. */
  watch: {
    getPreferences(): Promise<WatchPreferences>;
    setPreferences(patch: WatchPreferencesPatch): Promise<WatchPreferences>;
    onPreferences(listener: (preferences: WatchPreferences) => void): () => void;
  };
  /** The Orchestrate mini window (main/orchestrateMini): the stage feeds it and toggles it. */
  orchestrateMini: {
    /** The stage's current payload, or null when no orchestration is on stage. Main validates it. */
    publish(payload: OrchestrateMiniPayload | null): Promise<void>;
    /** Resolves with whether the window is open afterwards. */
    toggle(): Promise<boolean>;
    isOpen(): Promise<boolean>;
    onOpenChanged(listener: (open: boolean) => void): () => void;
  };
  /**
   * The developer log window's own surface. Used by the `#/dev-logs` route and nothing else.
   */
  devLog: {
    /** Everything retained so far. Pushes carry only what arrives after; ids say which. */
    getSnapshot(): Promise<DevLogSnapshot>;
    /** Empty the buffer in main as well as the window, so the memory actually goes. */
    clear(): Promise<void>;
    /** Put the lines the window is showing on the clipboard. */
    copy(text: string): Promise<void>;
    /** Subscribe to batches of newly captured records; returns the unsubscribe. */
    onRecords(listener: (records: DevLogRecord[]) => void): () => void;
    /** Report a renderer failure to the log. Fire-and-forget, so it cannot reject into a handler. */
    reportError(report: DevLogErrorReport): void;
  };
}
