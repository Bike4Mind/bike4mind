import { registerOrchestrationIpc } from './orchestrationIpc';
import { registerShellSandboxIpc } from './shellSandboxIpc';
import { registerSandboxNetworkIpc } from './sandboxNetworkIpc';
import { parseVersion } from '@shared/semver';
import { currentVersion } from '../appVersion';
import { createStudioDiagnostics } from './studio/StudioDiagnostics';
import { registerStudio } from './studio/registerStudio';
import { homedir } from 'node:os';
import { registerLibrary } from './library/registerLibrary';
import { registerFiles } from './files/registerFiles';
import { registerDictation } from '../dictation/registerDictation';
import { registerProductions } from './productions/registerProductions';
import { registerDirect } from './productions/registerDirect';
import { configureLinkedFolderStore } from './productions/linkedFolder';
import { configureProjectRefsStore } from './productions/projectRefs';
import { ProductionsClient, ProductionsError } from './productions/ProductionsClient';
import { readDirectPricing } from './productions/directPricing';
import { DirectModeStore } from './productions/localGeneration/DirectModeStore';
import { probeLocalSteps } from './productions/localGeneration/registry';
import { changedProductionId, isProductionTool } from './productions/productionChanged';
import { localImageEndpoint } from './productions/localGeneration/LocalImageEndpointPreference';
import { registerLocalImageEndpointIpc } from './productions/localGeneration/localImageEndpointIpc';
import { getLinkedFolder } from './productions/linkedFolder';
import { captureProjectPage } from './productions/projectCapture';
import { createKeyFrameBrandSource } from './productions/localGeneration/keyFrameBrand';
import { setKeyFrameBrandSource } from './productions/localGeneration/renderedFrameGenerator';
import { localImageBackendLabel } from './productions/localGeneration/keyFrameBackend';
import { copyFile, readFile, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { PERMISSION_LISTS, type PermissionRuleLists, type PermissionScope } from '@shared/permissions';
import {
  app,
  BrowserWindow,
  clipboard,
  ClipboardItem,
  dialog,
  ipcMain,
  nativeImage,
  net,
  shell,
  type WebContents,
} from 'electron';
import type { AuthState } from '@shared/auth';
import { isExternallyOpenable } from '@shared/externalLinks';
import { isOrchestratorLabel } from '@shared/chat';
import type {
  ChatApprovalAnswer,
  ChatArtifactPublishRequest,
  ChatStreamEvent,
  StartSpawnSuggestionRequest,
  StartSideChatRequest,
  UpdateProjectRequest,
} from '@shared/chat';
import { isCookieRetention, type BrowserCookieProfile, type CookieImportRequest } from '@shared/browserCookies';
import type { CapabilitySubject } from '@shared/capabilities';
import type {
  SkillMarketFilters,
  SkillMarketImportRequest,
  SkillMarketListingRef,
  SkillMarketWebTarget,
  SkillLocalRef,
  SkillPublishRequest,
  SkillSaveRequest,
  SkillSubmitVersionRequest,
} from '@shared/skillMarket';
import type { ShareDirectoryResult } from '@shared/directoryRequest';
import {
  IPC_CHANNELS,
  type ArchiveAnswer,
  type BrowserFreezeFrameRequest,
  type BrowserGoAction,
  type BrowserGoRequest,
  type BrowserNavigateRequest,
  type BrowserOpenArtifactRequest,
  type BrowserPaneBounds,
  type BrowserPaneRequest,
  type BrowserPaneState,
  type BrowserTabAction,
  type BrowserTabRequest,
} from '@shared/ipc';
import type { McpMutationResult, McpServerInput, McpServersState } from '@shared/mcp';
import { NO_SKILLS } from '@shared/skills';
import { onAuthStateChanged, type AuthService } from '../auth';
import { createMainLogger } from '../logger';
import { LocalContextPreference } from './LocalContextPreference';
import { SpawnLocationPreference } from './SpawnLocationPreference';
import { registerSpawnLocationIpc } from './spawnLocationIpc';
import { SPAWN_LOCATION_FILE_NAME } from '@shared/spawnLocation';
import { createLateReload } from './lateReload';
import { modelSettingsChanged, registerModelSettingsIpc } from './modelSettingsIpc';
import { ModelSettingsStore } from './ModelSettingsStore';
import { registerLocalContextIpc } from './localContextIpc';
import { localContextSizing, localHardware, localLlamaServer, relistAfterSave } from './localContextSizing';
import { findOnPath, resolveUserPath } from './tools/userPath';
import { SidebarSectionStore } from './SidebarSectionStore';
import { ComposerDraftStore } from './ComposerDraftStore';
import { registerComposerDraftsIpc } from './composerDraftsIpc';
import { registerImageMenuIpc } from './imageMenuIpc';
import { registerFilePathLinkIpc } from './filePathLinks';
import { registerSessionExportIpc } from './sessionExportIpc';
import { registerLocalDataExportIpc } from './localDataExportIpc';
import { confirmArchiveFromIpc } from './sessionArchive';
import { registerSessionCreateIpc } from './sessionCreateIpc';
import { ProjectCatalog } from './ProjectCatalog';
import { registerWebProjectsIpc } from './webProjectsIpc';
import { registerChatShareIpc } from './chatShareIpc';
import { openNotebookOnWeb, openProjectOnWeb } from '../handoff';
import { registerTemporarySessionIpc } from './temporarySessionIpc';
import { registerSessionOrchestrateIpc } from './sessionOrchestrateIpc';
import { placeNewSession, registerSidebarIpc } from './sidebarIpc';
import { BrowserManager, NO_PAGE } from './browser/BrowserManager';
import { IMAGE_BYTE_CAP, IMAGE_MAX_EDGE } from './attachments';
import { ArtifactLibrary } from './artifacts/ArtifactLibrary';
import { SkillMarket } from './skills/SkillMarket';
import { ArtifactPublisher } from './artifacts/ArtifactPublisher';
import { SharePublisher } from './artifacts/SharePublisher';
import { ArtifactCompiler } from './artifacts/ArtifactCompiler';
import createCompileWorker from './artifacts/compileWorker?nodeWorker';
import { registerArtifactProtocol } from './artifacts/sandboxProtocol';
import { registerModelProtocol } from './model3d/engineProtocol';
import { ModelLiveViews } from './model3d/ModelLiveViews';
import { ModelVersionStore } from './model3d/ModelVersionStore';
import { modelIpcHandlers } from './model3d/modelIpc';
import type { ChatService, ChatServiceDeps } from './ChatService';
import { logDownstream } from './devLogDownstream';
import { McpManager } from './mcp/McpManager';
import { McpServerStore } from './mcp/McpServerStore';
import { privateFile } from '../privateFile';
import { appSecretCipher } from '../secrets';
import { MediaApiClient } from './media/MediaApiClient';
import { MediaStore } from './media/MediaStore';
import { VideoJobScheduler } from './media/VideoJobScheduler';
import { VideoJobStore } from './media/VideoJobStore';
import { registerMediaProtocol } from './media/protocol';
import { ProductionMediaStore } from './productions/ProductionMediaStore';
import { registerProductionMediaProtocol } from './productions/productionMediaProtocol';
import type { SessionStore } from './SessionStore';
import { openLocalHistory } from './LocalHistory';
import { captureHistoryPage } from './captureHistoryPage';
import { forgetLocalContexts, forgetLocalContextOf, OllamaLocal } from './OllamaLocal';
import { registerModelServersIpc } from '../modelServers/ipc';
import { LocalModels, optionCatalogSampling, type CatalogSamplingHook } from '../modelServers/LocalModels';
import { hostLaunchers } from '../modelServers/LocalServerSupervisor';
import { ModelServerRegistry } from '../modelServers/ModelServerRegistry';
import { modelServerSshSetup } from '../modelServers/modelServerSshSetup';
import { ModelServerStore } from '../modelServers/ModelServerStore';
import { readHostOllamaEnv } from '../modelServers/observedOllama';
import { withEnteredSpecs } from '../models/enteredHardware';
import { machineView } from '../models/fit';
import { LOCAL_SERVER_ID } from '@shared/modelServers';
import { MODEL_SETTINGS_FILE_NAME } from '@shared/modelSettings';
import { assertScopeKey, sessionScopeFor, sessionScopeKey, sessionScopeKeyForChat } from './sessionScope';
import { readWorkspaceChanges } from './project/workspaceChanges';
import { registerApprovalLogExportIpc } from './permissions/approvalLogExportIpc';
import { formatApprovalSummary, readApprovalLog, summarizeApprovals } from './permissions/approvalSummary';
import { PermissionRuleStore } from './permissions/PermissionRuleStore';
import { CapabilityLedger } from './capabilities/CapabilityLedger';
import { capabilityHandlers, completeCapabilityMutation } from './capabilities/capabilityHandlers';
import { parseSkillsScope, skillsTrustTargetSchema } from './skills/scope';
import { detectLaunchSignals } from './launchSignals';
import { SpareWorktrees } from './project/workspace';
import { folderToRemember } from './project/recentFolderToRecord';
import type { BackgroundProcessRegistry } from './tools/BackgroundProcessRegistry';
import type { PreparedImage } from './tools/types';
import { parsePaneInput, SimulatorLiveView } from './simulator/SimulatorLiveView';
import { XcodeSimulatorDriver } from './simulator/XcodeSimulatorDriver';
import { registerPullRequests } from '../pr';
import type { PrMonitor } from '../pr/PrMonitor';
import { appWindows, focusedAppWindow } from '../windows';
import { createExportRenderer } from './productions/localExport/exportWindow';
import { LocalExports } from './productions/localExport/LocalExports';
import { registerClaudeImport, registerWebParts } from '../claudeImport';
import { fetchSignedBytes } from '../claudeImport/webParts';
import type { ClaudeImportService } from '../claudeImport/ClaudeImportService';
import type { HostEnvironment, HostEventSink } from '../../host';
import { composeHost, type ComposedHost } from '../../host/composeHost';
import { simulatorToolsPresent } from '../../host/nativePieces';
import { permissionRulesPath } from '../../host/permissionStack';
import { localHostControl } from '../host/localHostControl';
import { KNOWN_HOSTS_FILE_NAME } from '../host/remote/hostKeys/desktopKnownHosts';
import { nodePtyResolves } from '../terminal/nodePty';
import { openRuntimeSocket } from '../claudeImport/WebLiveSocket';
import type { LocalHost } from '../host/registerHostConnections';

const VERBOSE = process.env.B4M_DESKTOP_VERBOSE === '1';

function sameSubject(left: CapabilitySubject, right: CapabilitySubject): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === 'desktop-user') return true;
  if (left.kind === 'project' && right.kind === 'project') return left.directory === right.directory;
  return left.kind === 'session' && right.kind === 'session' && left.sessionId === right.sessionId;
}

/** Window (ms) that gathers late server listings into one chat model list reload; see lateReload.ts. */
const LATE_RELOAD_DEBOUNCE_MS = 250;

/** Re-encode quality for a downscaled screenshot. Text in a UI stays legible well below this. */
const SHRUNK_JPEG_QUALITY = 82;

/**
 * Downscale an oversized image with Electron's own decoder, so no image library is added.
 *
 * Returns null whenever it cannot help - a format nativeImage does not decode, or an image
 * already inside the limit - and the caller then keeps the original bytes. PNG is kept as PNG
 * when that is already small enough, because re-encoding a screenshot of text as JPEG blurs
 * exactly the part the user attached it for; JPEG is only the fallback for what is still large.
 */
export function shrinkImage(
  bytes: Buffer,
  mediaType: string,
  maxEdge: number
): { bytes: Buffer; mediaType: string } | null {
  const image = nativeImage.createFromBuffer(bytes);
  if (image.isEmpty()) return null;

  const { width, height } = image.getSize();
  const longEdge = Math.max(width, height);
  if (longEdge <= maxEdge && bytes.length <= IMAGE_BYTE_CAP) return null;

  const resized = longEdge > maxEdge ? image.resize(width >= height ? { width: maxEdge } : { height: maxEdge }) : image;
  if (resized.isEmpty()) return null;

  const asPng = resized.toPNG();
  if (asPng.length > 0 && asPng.length <= IMAGE_BYTE_CAP) return { bytes: asPng, mediaType: 'image/png' };

  const asJpeg = resized.toJPEG(SHRUNK_JPEG_QUALITY);
  if (asJpeg.length === 0) return null;
  return { bytes: asJpeg, mediaType: 'image/jpeg' };
}

/**
 * Fit an image a tool shows the model, as shrinkImage does an attachment. Unlike that one it
 * reports the sizes for the tool's result, and passes through what already fits so a GIF the
 * decoder reads keeps its frames.
 */
function prepareToolImage(bytes: Buffer, mediaType: string, maxBytes: number): PreparedImage | null {
  const image = nativeImage.createFromBuffer(bytes);
  if (image.isEmpty()) return null;

  const { width: sourceWidth, height: sourceHeight } = image.getSize();
  const oversized = Math.max(sourceWidth, sourceHeight) > IMAGE_MAX_EDGE;
  if (!oversized && bytes.length <= maxBytes) {
    return { bytes, mediaType, width: sourceWidth, height: sourceHeight, sourceWidth, sourceHeight };
  }

  const edge = sourceWidth >= sourceHeight ? { width: IMAGE_MAX_EDGE } : { height: IMAGE_MAX_EDGE };
  const resized = oversized ? image.resize({ ...edge, quality: 'best' }) : image;
  if (resized.isEmpty()) return null;
  const sizes = { ...resized.getSize(), sourceWidth, sourceHeight };

  const asPng = resized.toPNG();
  if (asPng.length > 0 && asPng.length <= maxBytes) return { bytes: asPng, mediaType: 'image/png', ...sizes };
  for (const quality of [SHRUNK_JPEG_QUALITY, 60]) {
    const asJpeg = resized.toJPEG(quality);
    if (asJpeg.length > 0 && asJpeg.length <= maxBytes) return { bytes: asJpeg, mediaType: 'image/jpeg', ...sizes };
  }
  return null;
}

/**
 * Build the chat service and expose it over IPC.
 *
 * Every channel here is main-side work on purpose: sending a message needs the access token,
 * which never leaves this process, so the renderer asks for a turn and receives text.
 */
function permissionScope(value: unknown): PermissionScope | null {
  if (!value || typeof value !== 'object') return null;
  const scope = value as { kind?: unknown; directory?: unknown };
  if (scope.kind === 'user') return { kind: 'user' };
  if (scope.kind === 'project' && typeof scope.directory === 'string' && isAbsolute(scope.directory)) {
    return { kind: 'project', directory: scope.directory };
  }
  return null;
}

function permissionLists(value: unknown): PermissionRuleLists | null {
  if (!value || typeof value !== 'object') return null;
  const lists: PermissionRuleLists = { allow: [], ask: [], deny: [] };
  for (const list of PERMISSION_LISTS) {
    const entries = (value as Record<string, unknown>)[list];
    if (entries === undefined) continue;
    if (!Array.isArray(entries) || !entries.every(entry => typeof entry === 'string')) return null;
    lists[list] = entries;
  }
  return lists;
}

export interface RegisteredChat {
  service: ChatService;
  /** The runtime and a tee of its pushes, for main/host to serve through the host protocol. */
  host: LocalHost;
  /** The user's permission rules; Bob's signed-in consent reads and saves site rules through it. */
  permissions: ComposedHost['permissions'];
  /** Background processes, exposed so main/index.ts can tear them down on every quit path. */
  background: BackgroundProcessRegistry;
  /** MCP connections, torn down on the same two quit passes for the same reason. */
  mcp: McpManager;
  /** The agent's hidden browser windows, closed with the last app window and on quit. */
  browser: BrowserManager;
  /** The live iOS Simulator view, whose stream is stopped on quit. */
  simulatorView: SimulatorLiveView;
  /** Each conversation's open 3D model, whose watchers are stopped on quit. */
  modelViews: ModelLiveViews;
  /** Each conversation's pull request, and the timers that watch it. */
  pullRequests: PrMonitor;
  /** Unsent composer text, written once more on quit in case a debounced save is still in flight. */
  composerDrafts: Pick<ComposerDraftStore, 'flushSync'>;
  /** Import from Claude; started once the window is up so it never delays launch. */
  claudeImport: ClaudeImportService;
  /** Spare checkouts, removed on the quit pass that can wait for git. */
  spareWorktrees: SpareWorktrees;
  /** Saved model servers, which the Models screen also pulls to and removes from. */
  modelServers: ModelServerRegistry;
  /** Stops their health checks and any pending model list reload, on quit. */
  stopModelServers(): void;
  /** Stops the servers Desktop started, on the quit pass that can wait. */
  stopLocalServers(): Promise<void>;
  /** The Settings choice of local model context, which the Models screen's fit badges also plan for. */
  localContext: LocalContextPreference;
  /** Per-model defaults; the fit badges plan for each model's own context and draft too. */
  modelSettings: ModelSettingsStore;
  /** The capability ledger, which the Models screen records approved downloads in. */
  capabilityLedger: CapabilityLedger;
  /** The one path that answers a tool approval; the menu bar and mini Tavern answer through it too. */
  respondToApproval(approvalId: string, answer: ChatApprovalAnswer): void;
  /** The session store, which the profile screen's local usage is counted from. */
  store: SessionStore;
}

/**
 * The pane rectangle, or null for anything that is not one.
 *
 * Checked rather than trusted even though the renderer is ours: these numbers go straight to
 * `setBounds`, and a NaN there puts a web page somewhere nobody can find it - including over
 * the composer.
 */
function paneBounds(value: unknown): BrowserPaneBounds | null {
  const bounds = value as Partial<BrowserPaneBounds> | null | undefined;
  if (!bounds) return null;
  const { x, y, width, height } = bounds;
  if (![x, y, width, height].every(side => typeof side === 'number' && Number.isFinite(side))) return null;
  if (width! < 1 || height! < 1) return null;
  return { x: Math.round(x!), y: Math.round(y!), width: Math.round(width!), height: Math.round(height!) };
}

/**
 * Where every picker in this file opens.
 *
 * Read from Electron rather than taken from a caller: a starting folder is the one dialog
 * input a crafted prompt could otherwise aim, and the grant picker below is the only way the
 * tools' reach is widened. It sets the first view and nothing else - the user still drives the
 * dialog, and cancelling still grants nothing.
 *
 * Home rather than a guess at something more relevant: with no defaultPath at all macOS falls
 * back to whatever NSOpenPanel last remembered, which is how the folder picker came to open in
 * Downloads for a user who had never pointed a project there.
 */
function pickerStart(): string {
  return app.getPath('home');
}

/** The OS folder picker, parented to the window that asked when there is one. */
async function pickDirectory(sender: WebContents): Promise<string | null> {
  const window = BrowserWindow.fromWebContents(sender);
  const properties: ('openDirectory' | 'createDirectory')[] = ['openDirectory', 'createDirectory'];
  const options = { properties, defaultPath: pickerStart() };
  const picked = await (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options));
  return picked.canceled || picked.filePaths.length === 0 ? null : picked.filePaths[0];
}

/** The OS file picker for attachments, parented to the window that asked; the files chosen, or none. */
export async function pickAttachmentFiles(sender: WebContents): Promise<string[]> {
  const window = BrowserWindow.fromWebContents(sender);
  const properties: ('openFile' | 'multiSelections')[] = ['openFile', 'multiSelections'];
  const options = { properties, defaultPath: pickerStart() };
  const picked = await (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options));
  return picked.canceled ? [] : picked.filePaths;
}

export function registerChat(
  auth: AuthService,
  /** What the local host reports as its version and how it hears of Desktop's sign-in changes. */
  localHost: { version: string; onAuthStateChanged(listener: (state: AuthState) => void): () => void },
  hooks: Pick<ChatServiceDeps, 'sessionClosed' | 'releaseSessionTerminals'> & {
    /** Revoking a model-pull grant in Settings stops that download; true once it no longer runs. */
    cancelModelPull?(key: string): Promise<boolean>;
    /** The curated list's projector sizes, so chat sizes a vision model the way the Models screen does. */
    pinnedProjectors?(): ReadonlyMap<string, number>;
    /** The curated family sampling for an installed local model; see ModelHubService.catalogSampling. */
    catalogSampling?: CatalogSamplingHook;
    /** Bob's service, so agents get the Bob tools where the server serves it. */
    bob?: ChatServiceDeps['bob'];
  } = {}
): RegisteredChat {
  const logger = createMainLogger(VERBOSE);
  const environment: HostEnvironment = {
    dataDirectory: app.getPath('userData'),
    homeDirectory: app.getPath('home'),
    appName: app.getName(),
    platform: process.platform,
    prerelease: (parseVersion(currentVersion())?.prerelease.length ?? 0) > 0,
    appVersion: currentVersion(),
  };
  const userData = environment.dataDirectory;
  const capabilityLedger = new CapabilityLedger(join(userData, 'capability-ledger.json'));
  // App-wide like approval-mode.json; see SidebarSectionStore.
  const sidebarSections = new SidebarSectionStore(join(userData, 'sidebar-sections.json'));
  const spareWorktrees = new SpareWorktrees();
  const home = environment.homeDirectory;
  // App-wide like sidebar-sections.json: session ids are unique across scopes.
  const composerDrafts = new ComposerDraftStore(join(userData, 'composer-drafts.json'));
  const composerDraftsLoaded = composerDrafts.load();
  const media = new MediaStore(join(userData, 'media'));
  configureLinkedFolderStore(join(userData, 'production-linked-folders.json'));
  configureProjectRefsStore(join(userData, 'production-project-refs.json'));
  registerMediaProtocol(media);
  registerArtifactProtocol();
  registerModelProtocol();
  const artifacts = new ArtifactPublisher(() => auth.getApiClient(), logger);
  const accountScopeKey = () => {
    const scope = sessionScopeFor(auth.getState());
    return scope ? sessionScopeKey(scope) : null;
  };
  const productionMedia = (scope: string) => new ProductionMediaStore(join(userData, 'production-media'), scope);
  registerProductionMediaProtocol(productionMedia, accountScopeKey);
  const artifactLibrary = new ArtifactLibrary(() => auth.getApiClient(), accountScopeKey, logger, {
    writeFile: (path, content) => writeFile(path, content, 'utf8'),
  });
  onAuthStateChanged(() => artifactLibrary.syncScope());
  const localContext = new LocalContextPreference(join(userData, 'local-context.json'));
  const spawnLocation = new SpawnLocationPreference(join(userData, SPAWN_LOCATION_FILE_NAME));
  const directModes = new DirectModeStore(join(userData, 'direct-step-modes.json'), line => logger.warn(line));
  // Context file IDs and storyboard briefs refer to a production on one account and server.
  const directDrafts = new Map<string, DirectModeStore>();
  const directDraftFor = (scope: string) => {
    const existing = directDrafts.get(scope);
    if (existing) return existing;
    const drafts = new DirectModeStore(
      join(userData, 'production-direct', assertScopeKey(scope), 'drafts.json'),
      line => logger.warn(line)
    );
    directDrafts.set(scope, drafts);
    return drafts;
  };
  const localSizing = localContextSizing({
    setting: () => localContext.read(),
    pinnedProjectors: () => hooks.pinnedProjectors?.() ?? new Map(),
    kvCacheType: () => modelServers.localKvCacheType(),
    flashAttention: () => modelServers.flashAttention(LOCAL_SERVER_ID),
  });
  const lateReload = createLateReload(() => {
    models.forgetLocal();
    send(IPC_CHANNELS.chatModelsChanged, undefined);
  }, LATE_RELOAD_DEBOUNCE_MS);
  const modelSettings = new ModelSettingsStore(join(userData, MODEL_SETTINGS_FILE_NAME), message =>
    logger.warn(message)
  );
  const loadSettings = (modelId: string) => modelSettings.get(modelId);
  // Encrypted like the MCP secrets: a server's token or header value never goes to plain JSON.
  const modelServerStore = new ModelServerStore(
    appSecretCipher(),
    privateFile(join(userData, 'model-servers.json')),
    logger
  );
  void modelServerStore
    .reencrypt()
    .catch(error => logger.warn(`MODEL SERVERS: could not re-save stored credentials: ${String(error)}`));
  const modelServers = new ModelServerRegistry({
    loadSettings,
    store: modelServerStore,
    logger,
    changed: servers => {
      models.expireLocal();
      send(IPC_CHANNELS.modelServersChanged, servers);
    },
    edited: () => models.forgetLocal(),
    listedLate: lateReload.notify,
    readOllamaEnv: url => readHostOllamaEnv(url),
    // Host keys are checked against the same known_hosts files as Remote Connections.
    sshSetup: modelServerSshSetup({ knownHostsFiles: [join(userData, KNOWN_HOSTS_FILE_NAME)] }),
    launchers: hostLaunchers({
      unifiedMemory: async () => (await localHardware.profile())?.memoryKind === 'unified',
      // The probe itself: hardware entered in Settings carries no vendor.
      gpuVendor: async () => (await localHardware.probed())?.gpuVendor ?? null,
    }),
    ownedServers: privateFile(join(userData, 'local-servers.json')),
    ownedCipher: appSecretCipher(),
    localSpecsChanged: () => {
      forgetLocalContexts();
      localSizing.forget?.();
      models.forgetLocal();
    },
  });
  localHardware.setOverride(probed => withEnteredSpecs(probed, modelServers.specs(LOCAL_SERVER_ID)));
  const serversLoaded = modelServers
    .start()
    .catch(error => logger.warn(`MODEL SERVERS: could not load: ${String(error)}`));
  localHardware.setLlamaServer(
    localLlamaServer({
      views: () => serversLoaded.then(() => modelServers.views()),
      onPath: async () => findOnPath('llama-server', await resolveUserPath()),
    }),
    message => logger.warn(message)
  );
  modelServers.onServerSaved(relistAfterSave(localHardware, () => modelServers.views(), logger));
  void localHardware.profile();
  const local = new LocalModels(
    new OllamaLocal((url, init) => net.fetch(url, init), localSizing, undefined, loadSettings),
    modelServers,
    // Matched on every server; requestGeneration keeps each server to the fields it takes.
    optionCatalogSampling(hooks.catalogSampling)
  );
  const send = (channel: string, payload: unknown) => {
    logDownstream(channel, payload);
    for (const window of appWindows()) {
      window.webContents.send(channel, payload);
    }
  };

  const historyScopeKey = () => sessionScopeKeyForChat(auth.getState());

  const projectCatalog = new ProjectCatalog({
    api: () => auth.getApiClient(),
    scopeKey: accountScopeKey,
    publish: state => send(IPC_CHANNELS.webProjectsChanged, state),
    logger,
  });
  onAuthStateChanged(() => projectCatalog.syncScope());

  // Windows get stream events from the host protocol (HostServer); this is main's own reaction to them.
  const observeStreamEvent = (event: ChatStreamEvent) => {
    logDownstream('session/event', event);
    if (event.type === 'tool-start') pullRequests.observeToolStart(event.sessionId, event.call);
    if (event.type === 'tool-end') pullRequests.observeToolEnd(event.sessionId, event.call);
    if (event.type === 'tool-end' && isProductionTool(event.call.name)) {
      void changedProductionId(event.sessionId, store)
        .then(id => {
          if (!id) return;
          productions.forgetPoster(id);
          send(IPC_CHANNELS.productionsChanged, { id });
        })
        .catch(error => logger.warn(`PRODUCTIONS: could not report a director change: ${String(error)}`));
    }
    if (event.type === 'tool-end' && event.call.media?.length) {
      void studioIntegration
        .indexChatSession(event.sessionId)
        .catch(() => createStudioDiagnostics(logger)('asset-index', { sessionId: event.sessionId }));
    }
  };

  const videoJobs = new VideoJobScheduler({
    store: new VideoJobStore(media),
    media,
    connection: () => {
      const api = auth.getApiClient();
      const scope = sessionScopeFor(auth.getState());
      return api && scope
        ? { client: new MediaApiClient(api), scope: `${scope.environmentUrl}|${scope.accountId}` }
        : null;
    },
    emit: (sessionId, job) => {
      // Through the relay, so windows hear it over the host protocol as well as main reacting.
      runtimeEvents.streamEvent(runtime.eventLog.append({ type: 'video-job', sessionId, job }));
      if (job.state === 'succeeded' && job.media)
        void studioIntegration
          .indexChatSession(sessionId, true)
          .catch(() => createStudioDiagnostics(logger)('asset-index', { sessionId }));
    },
    logger,
  });

  // Constructed here rather than beside ArtifactPublisher because it needs `send`, which is
  // declared above. Note what it is NOT given: no hook into the turn, no tool registration.
  // Publishing happens only when the IPC handler below is invoked from the publish button.
  const sharePublisher = new SharePublisher(
    () => auth.getApiClient(),
    () => auth.getState().user?.id,
    logger,
    progress => send(IPC_CHANNELS.chatArtifactPublishProgress, progress)
  );

  // Encrypted for the same reason as the auth vault: an env variable holding an API key and a
  // header holding a bearer token are credentials, and neither goes to plain JSON in userData.
  const mcpServerStore = new McpServerStore(appSecretCipher(), privateFile(join(userData, 'mcp-servers.json')), logger);
  void mcpServerStore
    .reencrypt()
    .catch(error => logger.warn(`MCP: could not re-save stored secrets: ${String(error)}`));
  const mcp = new McpManager(mcpServerStore, logger, (state: McpServersState) =>
    send(IPC_CHANNELS.mcpServersChanged, state)
  );

  const browser = new BrowserManager(
    (sessionId, state) => send(IPC_CHANNELS.browserPageState, { sessionId, ...state }),
    () => send(IPC_CHANNELS.browserCookiesChanged, undefined),
    (sessionId, snapshot) =>
      captureHistoryPage(sessionId, snapshot.model, {
        history,
        store,
        scopeKey: historyScopeKey,
      }),
    join(userData, 'browser-cookie-retention.json')
  );

  const modelViews = new ModelLiveViews(
    {
      state: (sessionId, state) => send(IPC_CHANNELS.modelState, { sessionId, state }),
      // One rendering is enough: the focused app window, else the first.
      captureTarget: () => {
        const target = focusedAppWindow();
        return target && !target.isDestroyed() ? target.webContents.id : null;
      },
      captureRequest: (target, request) => {
        const window = appWindows().find(entry => !entry.isDestroyed() && entry.webContents.id === target);
        if (!window) return false;
        window.webContents.send(IPC_CHANNELS.modelCaptureRequest, request);
        return true;
      },
      versionsChanged: sessionId => send(IPC_CHANNELS.modelVersions, { sessionId }),
    },
    {},
    new ModelVersionStore(join(userData, 'model-versions'), { warn: message => logger.warn(message) })
  );

  const simulatorDriver = new XcodeSimulatorDriver();
  const simulatorView = new SimulatorLiveView(
    simulatorDriver,
    {
      state: state => send(IPC_CHANNELS.simulatorState, state),
      // Not through `send`: it logs every payload, and these are frames at 10 a second.
      frame: (udid, jpeg) => {
        for (const window of appWindows()) window.webContents.send(IPC_CHANNELS.simulatorFrame, { udid, bytes: jpeg });
      },
    },
    { available: simulatorToolsPresent(environment.platform) }
  );

  const events: HostEventSink = {
    streamEvent: observeStreamEvent,
    sessionSummary: summary => logDownstream('session/summaryChanged', summary),
    sessionStatus: (event, statusChanged) => {
      logDownstream('session/statusChanged', event);
      // Only reached once a turn has run, long after pullRequests below exists. A background job
      // starting or ending can re-send the same status without a new turn, so only a real change settles one.
      if (statusChanged && (event.status === 'done' || event.unreadReply)) pullRequests.turnSettled(event.sessionId);
    },
    queueChanged: event => logDownstream('session/queueChanged', event),
    taskDecisions: decisions => logDownstream('session/taskDecisionsChanged', decisions),
  };

  const host = composeHost({
    environment,
    auth,
    logger,
    control: localHostControl({
      auth,
      onAuthStateChanged: localHost.onAuthStateChanged,
      dataDirectory: userData,
      homeDirectory: home,
      version: localHost.version,
      log: message => logger.warn(message),
    }),
    shrinkImage,
    models: { local, changed: () => send(IPC_CHANNELS.chatModelsChanged, null) },
    events,
    machine: {
      browser,
      model: modelViews,
      prepareImage: prepareToolImage,
    },
    collaborators: {
      composerDrafts,
      modelSettings,
      spawnLocation,
      capabilities: {
        grant: async input => {
          await capabilitiesReady;
          return capabilityLedger.grant(input);
        },
        revokeMatching: async match => {
          await capabilitiesReady;
          return capabilityLedger.revokeMatching(match);
        },
      },
      spareWorktrees,
      media,
      bob: hooks.bob,
      videoJobs,
      directModes: {
        read: id => directModes.read(id),
        readVoice: id => directModes.readVoice(id),
        readLook: id => directModes.readLook(id),
        rememberBrief: (scope, id, brief) => directDraftFor(scope).writeDirectedBrief(id, brief),
        readContextFiles: (scope, id) => directDraftFor(scope).readFiles(id),
      },
      productionMedia,
      sidebarSections,
      mcp,
      pullRequests: () => pullRequests,
      local,
      artifacts,
      modelServerNames: async () => new Map((await modelServers.views()).map(server => [server.id, server.name])),
      discardUnsentWebNotebook: notebookId => claudeImport.discardUnsentWebNotebook(notebookId),
      webProjectIdFor: notebookId => projectCatalog.projectIdForNotebook(notebookId),
      onWebProjectMissing: () => void projectCatalog.refresh(),
    },
    hooks: {
      sessionClosed: hooks.sessionClosed,
      releaseSessionTerminals: hooks.releaseSessionTerminals,
    },
    optional: {
      history: (changed, messagesEnabled) =>
        openLocalHistory(join(userData, 'local-history.sqlite'), historyScopeKey, changed, messagesEnabled, reason =>
          logger.warn(`CHAT: local history file was unreadable (${reason}); set it aside and started a new one`)
        ),
      simulator: { driver: simulatorDriver, view: simulatorView },
      resolvePty: nodePtyResolves,
    },
  });
  // The runtime's own sink, so a change main makes outside the runtime reaches the host protocol too.
  const {
    runtime,
    events: runtimeEvents,
    protection,
    projectTrust,
    skills,
    permissions,
    attachments,
    models,
    history,
  } = host;
  const skillMarket = new SkillMarket({
    getApiClient: () => auth.getApiClient(),
    getEnvironmentUrl: () => auth.getState().environment.url,
    catalog: skills,
    openExternal: url => shell.openExternal(url),
    getUserId: () => auth.getState().user?.id ?? null,
    // The same root listSkills resolves, so only a skill Customize could show is readable.
    localSkill: async (sessionId, name) => {
      const session = sessionId ? await store.get(sessionId) : null;
      return skills.get(session?.project?.workingDirectory ?? null, name);
    },
    writeClipboard: text => clipboard.writeText(text),
    logger,
  });
  const { service, store, access, approvals, approvalLog, background } = runtime;
  store.onTemporaryLeftover = ids => void service.purgeTemporarySessions(ids);
  const capabilitiesReady = Promise.all([
    access.list(),
    projectTrust.list(),
    new PermissionRuleStore(permissionRulesPath(userData)).read(),
  ])
    .then(async ([roots, trustedProjects, stored]) => {
      await capabilityLedger.migrate({ roots, trustedProjects, permissions: stored });
    })
    .catch(error => logger.warn(`CAPABILITIES: could not migrate grants: ${String(error)}`));

  // Reaches the service only through `chat`, which is first called long after both exist.
  const pullRequests = registerPullRequests({
    path: join(userData, 'pull-requests.json'),
    reviewsPath: join(userData, 'review-targets.json'),
    autoFixAttemptsPath: join(userData, 'auto-fix-attempts.json'),
    automationDefaultsPath: join(userData, 'pr-automation-defaults.json'),
    chat: () => service,
    store,
    logger,
    send,
    sessionSummary: summary => runtimeEvents.sessionSummary(summary),
  });

  const studioIntegration = registerStudio({
    logger,
    ipc: ipcMain,
    directory: userData,
    sessions: store,
    service,
    attachments,
    media,
    models,
    auth,
    videoJobs: sessionId => videoJobs.list(sessionId),
    changed: event => send(IPC_CHANNELS.studioChanged, event),
  });
  registerLibrary({ ipc: ipcMain, directory: userData, sessions: store, media, auth });
  const filesService = registerFiles({ ipc: ipcMain, userData, sessions: store, media, auth, send });
  onAuthStateChanged(() => filesService.syncScope());
  registerDictation({ ipc: ipcMain, auth });
  const productions = registerProductions({
    ipc: ipcMain,
    sessions: store,
    media,
    productionMedia,
    productionMediaScope: accountScopeKey,
    warn: message => logger.warn(message),
    auth,
    reveal: path => shell.showItemInFolder(path),
    localExports: new LocalExports({
      store: productionMedia,
      currentScope: accountScopeKey,
      render: createExportRenderer({ warn: message => logger.warn(message) }),
      onChanged: event => send(IPC_CHANNELS.productionsLocalExportChanged, event),
      warn: message => logger.warn(message),
    }),
    pickExportPath: async (sender, fileName) => {
      const options = {
        title: 'Save a copy of the export',
        defaultPath: join(app.getPath('downloads'), fileName),
        filters: [{ name: 'MP4 video', extensions: ['mp4'] }],
      };
      const window = BrowserWindow.fromWebContents(sender);
      const picked = await (window ? dialog.showSaveDialog(window, options) : dialog.showSaveDialog(options));
      return picked.canceled || !picked.filePath ? null : picked.filePath;
    },
  });
  registerDirect(ipcMain, () => {
    const api = auth.getSessionBoundApiClient();
    const scope = accountScopeKey();
    const drafts = scope ? directDraftFor(scope) : undefined;
    const assertCurrent = () => {
      if (!api || !scope) throw new ProductionsError('signed-out', 'Sign in to direct a production.');
      if (api !== auth.getSessionBoundApiClient() || scope !== accountScopeKey()) {
        throw new ProductionsError('signed-out', 'The selected account or server changed. Reopen the production.');
      }
    };
    const directClient = () => {
      assertCurrent();
      if (!api) throw new ProductionsError('signed-out', 'Sign in to direct a production.');
      return new ProductionsClient(api);
    };
    return {
      assertCurrent,
      getProduction: async id => directClient().get(id),
      listSessions: () => store.list(),
      createDirectedSession: (productionId, title) => service.createDirectedSession(productionId, title, assertCurrent),
      saveSteps: async (id, directorSteps) =>
        directClient().updateContent(id, { directorSteps }, 'Saving the Direct steps'),
      readModes: id => directModes.read(id),
      saveModes: (id, modes) => {
        assertCurrent();
        return directModes.write(id, modes);
      },
      readVoice: id => directModes.readVoice(id),
      saveVoice: (id, voice) => directModes.writeVoice(id, voice),
      readLook: id => directModes.readLook(id),
      saveLook: (id, look) => {
        assertCurrent();
        return directModes.writeLook(id, look);
      },
      probeLocal: () => probeLocalSteps(),
      warn: line => logger.warn(line),
      saveBrief: async (id, brief) => directClient().updateContent(id, { brief }, 'Saving the brief'),
      ...(drafts && {
        readFiles: (id: string) => drafts.readFiles(id),
        saveFiles: (id: string, files: Parameters<DirectModeStore['writeFiles']>[1]) => {
          assertCurrent();
          return drafts.writeFiles(id, files);
        },
        readDirectedBrief: (id: string) => drafts.readDirectedBrief(id),
        saveDirectedBrief: (id: string, brief: string) => {
          assertCurrent();
          return drafts.writeDirectedBrief(id, brief);
        },
      }),
      saveBrandKit: async (id, brandKit) => directClient().updateContent(id, { brandKit }, 'Saving the product images'),
      pricing: () =>
        readDirectPricing(
          {
            imageModels: () => models.listImageModels(),
            videoModels: () => models.listVideoModels(),
            musicModels: async () => (api ? new MediaApiClient(api).listMusicModels() : []),
            directorModel: () => service.directorModel(),
          },
          line => logger.warn(line)
        ),
      localImageBackend: () => localImageBackendLabel(),
    };
  });
  localImageEndpoint.useFile(join(userData, 'local-image-endpoint.json'));
  registerLocalImageEndpointIpc(ipcMain, localImageEndpoint);
  setKeyFrameBrandSource(
    async (productionId, workDir, signal) => {
      const api = auth.getSessionBoundApiClient();
      if (!api) throw new ProductionsError('signed-out', 'Sign in to direct a production.');
      const files = new MediaApiClient(api);
      const productions = new ProductionsClient(api);
      return createKeyFrameBrandSource({
        getBrandKit: async id => (await productions.get(id)).brandKit,
        getFile: id => files.getFile(id),
        openDownload: (url, abort) => files.openVideoDownload(url, abort),
        getLinkedFolder,
        capture: async page => {
          const { timeline } = await productions.get(productionId);
          return captureProjectPage({ ...page, aspectRatio: timeline.outputs[0]?.aspectRatio ?? '16:9' });
        },
        warn: line => logger.warn(line),
      })(productionId, workDir, signal);
    },
    {
      scope: () => (auth.getSessionBoundApiClient() ? accountScopeKey() : null),
      warn: line => logger.warn(line),
    }
  );
  service.studioDisposed = studioIntegration.dispose;
  service.studioWithSessionDeletion = studioIntegration.withSessionDeletion;

  registerModelServersIpc(ipcMain, modelServers, async () => {
    const probed = await localHardware.probed();
    return probed && machineView(probed);
  });
  ipcMain.handle(IPC_CHANNELS.chatListSuggestionModels, () => service.listSuggestionModels());
  registerLocalContextIpc(ipcMain, {
    preference: localContext,
    forget: () => {
      forgetLocalContexts();
      localSizing.forget?.();
      models.forgetLocal();
    },
    fit: () => local.contextFit(),
    broadcast: setting => send(IPC_CHANNELS.chatLocalContextChanged, setting),
  });
  registerSpawnLocationIpc(ipcMain, {
    preference: spawnLocation,
    broadcast: location => send(IPC_CHANNELS.chatSpawnLocation, location),
  });
  ipcMain.handle(IPC_CHANNELS.chatListCreationTools, (_event, model: string) => service.listCreationTools(model));
  // Archiving itself goes through session/setArchived; only the question is asked here, where
  // Electron's dialog lives.
  ipcMain.handle(IPC_CHANNELS.chatConfirmArchive, async (event, raw: unknown): Promise<ArchiveAnswer | null> => {
    const window = BrowserWindow.fromWebContents(event.sender);
    return confirmArchiveFromIpc(raw, options =>
      window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options)
    );
  });
  ipcMain.handle(IPC_CHANNELS.chatListSkills, (_event, raw: unknown) => {
    const scope = parseSkillsScope(raw);
    return scope ? service.listSkills(scope) : NO_SKILLS;
  });
  // Coerced rather than trusted, like the approval mode above: this is the only door to project
  // trust, so anything that is not an explicit `true` has to land as "not trusted".
  ipcMain.handle(
    IPC_CHANNELS.chatSetProjectSkillsTrusted,
    (_event, raw: unknown, trusted: boolean, expectedProjectDirectory: unknown) => {
      const scope = parseSkillsScope(raw);
      const target = skillsTrustTargetSchema.safeParse(expectedProjectDirectory);
      return scope && target.success
        ? service.setProjectSkillsTrusted(scope, trusted === true, target.data)
        : NO_SKILLS;
    }
  );
  ipcMain.handle(IPC_CHANNELS.skillMarketBrowse, (_event, filters: SkillMarketFilters, page: number) =>
    skillMarket.browse(filters, Number.isInteger(page) && page > 0 ? page : 1)
  );
  ipcMain.handle(IPC_CHANNELS.skillMarketRecommended, () => skillMarket.recommended());
  ipcMain.handle(IPC_CHANNELS.skillMarketListing, (_event, ref: SkillMarketListingRef) =>
    skillMarket.listing(ref ?? {})
  );
  ipcMain.handle(IPC_CHANNELS.skillMarketImport, (_event, request: SkillMarketImportRequest) =>
    skillMarket.importListing(request)
  );
  ipcMain.handle(IPC_CHANNELS.skillMarketImports, () => skillMarket.imports());
  ipcMain.handle(IPC_CHANNELS.skillMarketOpenOnWeb, (_event, target: SkillMarketWebTarget) =>
    skillMarket.openOnWeb(target)
  );
  ipcMain.handle(IPC_CHANNELS.skillMarketReadLocal, (_event, ref: SkillLocalRef) => skillMarket.readLocalSkill(ref));
  ipcMain.handle(IPC_CHANNELS.skillMarketPickUpload, event => {
    const window = BrowserWindow.fromWebContents(event.sender);
    return skillMarket.pickUploadSource(options =>
      window
        ? dialog.showOpenDialog(window, { ...options, defaultPath: pickerStart() })
        : dialog.showOpenDialog(options)
    );
  });
  ipcMain.handle(IPC_CHANNELS.skillMarketSave, (_event, request: SkillSaveRequest) => skillMarket.saveSkill(request));
  ipcMain.handle(IPC_CHANNELS.skillMarketOrgs, () => skillMarket.organizations());
  ipcMain.handle(IPC_CHANNELS.skillMarketPublish, (_event, request: SkillPublishRequest) =>
    skillMarket.publish(request)
  );
  ipcMain.handle(IPC_CHANNELS.skillMarketSubmitVersion, (_event, request: SkillSubmitVersionRequest) =>
    skillMarket.submitVersion(request)
  );
  ipcMain.handle(IPC_CHANNELS.skillMarketMine, () => skillMarket.mine());
  ipcMain.handle(IPC_CHANNELS.skillMarketWithdraw, (_event, listingId: string) => skillMarket.withdraw(listingId));
  ipcMain.handle(IPC_CHANNELS.skillMarketCopyShareLink, (_event, listingId: string) =>
    skillMarket.copyShareLink(listingId)
  );
  ipcMain.handle(IPC_CHANNELS.skillMarketOpenSource, (_event, url: string) => skillMarket.openSourceUrl(url));
  ipcMain.handle(IPC_CHANNELS.chatSettleLocalModel, (_event, sessionId: string) =>
    service.settleSessionModel(sessionId)
  );
  ipcMain.handle(IPC_CHANNELS.chatGetTurnExtensions, () => runtime.turnExtensions.read());
  // Coerced by the preference: anything out of range is saved as the default.
  ipcMain.handle(IPC_CHANNELS.chatSetTurnExtensions, (_event, extensions: unknown) =>
    runtime.turnExtensions.record(extensions)
  );
  registerShellSandboxIpc(ipcMain, runtime.shellSandbox);
  registerSandboxNetworkIpc(ipcMain, runtime.sandboxNetwork, store);
  registerModelSettingsIpc(ipcMain, modelSettings, {
    offer: (modelId, draftTokens) => local.loadOffer(modelId, draftTokens),
    changed: modelSettingsChanged({
      forgetContext: forgetLocalContextOf,
      refreshModels: () => models.forgetLocal(),
      announce: () => send(IPC_CHANNELS.chatModelsChanged, undefined),
    }),
  });
  ipcMain.handle(IPC_CHANNELS.chatSetSessionOrchestratorLabel, (_event, sessionId: string, label: unknown) => {
    if (!isOrchestratorLabel(label)) throw new Error(`Unknown orchestrator label: ${String(label)}`);
    return service.setSessionOrchestratorLabel(sessionId, label);
  });
  registerSessionOrchestrateIpc(ipcMain, service);
  ipcMain.handle(IPC_CHANNELS.chatContinueAsLocalCopy, (_event, sessionId: unknown, attachmentIds: unknown) => {
    if (typeof sessionId !== 'string') return { ok: false, error: 'That conversation no longer exists.' };
    const ids = attachmentIds ?? [];
    if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) {
      return { ok: false, error: 'Those attachments are no longer available.' };
    }
    return service.continueAsLocalCopy(sessionId, ids);
  });
  registerOrchestrationIpc(ipcMain, service);
  // Decisions asked before a restart badge the dock and notify even before a window asks for them.
  void service.listTaskDecisions();
  ipcMain.handle(IPC_CHANNELS.chatListSessions, () => runtime.listSessions());
  ipcMain.handle(IPC_CHANNELS.permissionsGetState, () => permissions.state());
  // Shapes checked here: this is the only door a rule comes in by besides the approval card.
  ipcMain.handle(IPC_CHANNELS.permissionsSetRules, async (_event, scope: unknown, lists: unknown) => {
    const parsedScope = permissionScope(scope);
    const parsedLists = permissionLists(lists);
    if (!parsedScope || !parsedLists) return { ok: false, error: 'Not a permission rule list.' };
    await capabilitiesReady;
    const result = await permissions.setRules(parsedScope, parsedLists);
    if (!result.ok) return result;
    return completeCapabilityMutation(
      result,
      async () => {
        const subject =
          parsedScope.kind === 'project'
            ? ({ kind: 'project', directory: resolve(parsedScope.directory) } as const)
            : ({ kind: 'desktop-user' } as const);
        await capabilityLedger.revokeMatching(
          grant =>
            grant.capability === 'tool' &&
            grant.scope.kind === 'permission-rule' &&
            sameSubject(grant.subject, subject) &&
            !parsedLists.allow.includes(grant.scope.value)
        );
        const active = (await capabilityLedger.state()).grants.filter(
          grant => !grant.revokedAt && grant.scope.kind === 'permission-rule' && sameSubject(grant.subject, subject)
        );
        for (const rule of parsedLists.allow) {
          if (active.some(grant => grant.scope.kind === 'permission-rule' && grant.scope.value === rule)) continue;
          await capabilityLedger.grant({
            subject,
            capability: 'tool',
            scope: { kind: 'permission-rule', value: rule },
            source: 'permission-rule',
          });
        }
      },
      logger,
      () => {
        void approvals.settleCovered();
      }
    );
  });
  ipcMain.handle(IPC_CHANNELS.permissionsSetSharing, (_event, share: unknown) =>
    permissions.setShareClaudeCode(share === true)
  );
  // Forgetting only narrows what runs unasked, so the renderer may ask for it; remembering is main-only (the card).
  ipcMain.handle(IPC_CHANNELS.permissionsForgetLaunch, async (_event, launch: unknown) => {
    const { directory, command } = (launch ?? {}) as { directory?: unknown; command?: unknown };
    if (typeof directory !== 'string' || !isAbsolute(directory) || typeof command !== 'string') {
      return permissions.state();
    }
    return permissions.forgetLaunch({ directory, command });
  });
  // Written only where the user picks in the save dialog: the digest never leaves the machine otherwise.
  ipcMain.handle(IPC_CHANNELS.permissionsExportApprovalSummary, async event => {
    const options = {
      defaultPath: join(app.getPath('downloads'), `approval-summary-${new Date().toISOString().slice(0, 10)}.md`),
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    };
    const window = BrowserWindow.fromWebContents(event.sender);
    const picked = await (window ? dialog.showSaveDialog(window, options) : dialog.showSaveDialog(options));
    if (picked.canceled || !picked.filePath) return false;
    const entries = await readApprovalLog([approvalLog.rotatedPath, approvalLog.filePath]);
    await writeFile(picked.filePath, formatApprovalSummary(summarizeApprovals(entries)), 'utf8');
    return true;
  });
  registerApprovalLogExportIpc(ipcMain, {
    readEntries: () => readApprovalLog([approvalLog.rotatedPath, approvalLog.filePath], { strict: true }),
    pickSavePath: async (sender, options) => {
      const window = BrowserWindow.fromWebContents(sender);
      const picked = await (window ? dialog.showSaveDialog(window, options) : dialog.showSaveDialog(options));
      return picked.canceled || !picked.filePath ? null : picked.filePath;
    },
    writeFile: (path, content) => writeFile(path, content, 'utf8'),
    downloadsDirectory: () => app.getPath('downloads'),
    now: () => new Date(),
  });
  const capabilityIpc = capabilityHandlers({
    ledger: capabilityLedger,
    ready: capabilitiesReady,
    scopeKey: () => store.scopeKey(),
    sessions: () => store.list(),
    targets: {
      approvals,
      removeSessionDirectory: async (sessionId, directory) => {
        const scopeKey = store.scopeKey();
        const session = await store.get(sessionId);
        const directories = [...(session?.grantedDirectories ?? []), ...(session?.project?.contextDirectories ?? [])];
        if (scopeKey !== store.scopeKey() || !directories.includes(directory)) return false;
        return (await service.removeContextDirectory(sessionId, directory, false, scopeKey)) !== null;
      },
      revokeRoot: async root => {
        if (!(await access.list()).includes(root)) return false;
        await access.revoke(root);
        service.refreshAccessScopes();
        return true;
      },
      untrustProject: async directory => {
        if (!(await projectTrust.isTrusted(directory))) return false;
        await skills.setTrusted(directory, false);
        permissions.invalidate();
        return true;
      },
      revokeAllow: (scope, rule) => permissions.revokeAllow(scope, rule),
      cancelModelPull: key => hooks.cancelModelPull?.(key) ?? Promise.resolve(false),
    },
  });
  ipcMain.handle(IPC_CHANNELS.capabilitiesGetState, () => capabilityIpc.getState());
  ipcMain.handle(IPC_CHANNELS.capabilitiesRevoke, (_event, grantId: unknown) => capabilityIpc.revoke(grantId));
  registerTemporarySessionIpc(ipcMain, service);
  registerWebProjectsIpc(ipcMain, {
    catalog: projectCatalog,
    getSession: sessionId => store.get(sessionId),
    openProjectOnWeb: projectId => openProjectOnWeb(auth, projectId),
    logger,
  });
  registerChatShareIpc(ipcMain, {
    getHttp: () => auth.getApiClient()?.getAxiosInstance() ?? null,
    getUserId: () => auth.getState().user?.id,
    getSession: sessionId => store.get(sessionId),
    openNotebookOnWeb: notebookId => openNotebookOnWeb(auth, notebookId),
    logger,
  });
  registerSessionCreateIpc(ipcMain, {
    createSession: (mode, options) => runtime.createSession(mode, options),
    createWebSession: async request => {
      let created: Awaited<ReturnType<typeof claudeImport.createWebChat>>;
      try {
        created = (await service.firstSendStaysLocal(request)) ? null : await claudeImport.createWebChat(request);
      } catch (error) {
        logger.warn(`CHAT: starting a local chat, as a web chat could not start: ${String(error)}`);
        return null;
      }
      // "New chat in project": in the project before its first turn, so that turn carries it. A
      // failed add leaves an ordinary web chat, which the sidebar then draws outside the project.
      const notebookId = created?.importOrigin?.sourceId;
      if (created && request.projectId && notebookId) {
        await projectCatalog
          .add(request.projectId, notebookId)
          .catch((error: unknown) =>
            logger.warn(`PROJECTS: could not add a new chat to its project: ${String(error)}`)
          );
      }
      return created;
    },
    place: (sessionId, sectionId) =>
      placeNewSession(sidebarSections, sessionId, sectionId, error =>
        logger.warn(`CHAT: could not place new session in its sidebar section: ${String(error)}`)
      ),
  });

  ipcMain.handle(IPC_CHANNELS.chatUpdateProject, async (_event, request: UpdateProjectRequest) => {
    const result = await service.updateProject(request);
    void runtime.rememberRecentFolder(folderToRemember(request, result));
    return result;
  });

  ipcMain.handle(IPC_CHANNELS.chatPickProjectDirectory, (event): Promise<string | null> => pickDirectory(event.sender));
  ipcMain.handle(IPC_CHANNELS.chatLaunchSignals, () =>
    detectLaunchSignals({ home: homedir(), recentFolders: () => runtime.listRecentFolders() })
  );

  ipcMain.handle(
    IPC_CHANNELS.chatAddContextDirectory,
    async (event, sessionId: string, path?: unknown): Promise<ShareDirectoryResult> => {
      if (typeof path === 'string') return service.shareDirectory(sessionId, path);
      const directory = await pickDirectory(event.sender);
      if (!directory) return { status: 'cancelled' };
      return service.shareDirectory(sessionId, directory);
    }
  );

  ipcMain.handle(IPC_CHANNELS.chatRemoveContextDirectory, (_event, sessionId: string, directory: string) =>
    service.removeContextDirectory(sessionId, directory)
  );
  // Keyed by session rather than by a path from the renderer, so this only ever reads the folder
  // the session's own tools run in. A failure is logged, not shown: the bar is a passive readout,
  // and a repository git cannot read already says so on the branch chip beside it.
  ipcMain.handle(IPC_CHANNELS.chatWorkspaceChanges, async (_event, sessionId: unknown) => {
    if (typeof sessionId !== 'string') return null;
    const session = await store.get(sessionId);
    try {
      return await readWorkspaceChanges(session?.project);
    } catch (err) {
      logger.warn(`CHAT: could not read workspace changes for ${sessionId}: ${String(err)}`);
      return null;
    }
  });
  const isIdList = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every(id => typeof id === 'string');
  ipcMain.handle(IPC_CHANNELS.chatInspectWorktreeRemoval, (_event, sessionId: unknown, alsoDeleting: unknown) => {
    if (typeof sessionId !== 'string') throw new Error('Invalid conversation id');
    if (alsoDeleting !== undefined && !isIdList(alsoDeleting)) throw new Error('Invalid conversation list');
    return service.inspectSessionWorktreeRemoval(sessionId, alsoDeleting);
  });
  // Only a repository the user already has a conversation or recent folder for is ever touched.
  const knownRepository = async (directory: string) => {
    if (!(await runtime.isKnownRepository(directory))) throw new Error('Unknown project directory');
  };
  ipcMain.handle(IPC_CHANNELS.chatListWorktrees, async (_event, directory: unknown) => {
    if (typeof directory !== 'string') throw new Error('Invalid project directory');
    await knownRepository(directory);
    return service.listWorktrees(directory);
  });
  ipcMain.handle(IPC_CHANNELS.chatRemoveWorktrees, async (_event, directory: unknown, paths: unknown) => {
    if (typeof directory !== 'string') throw new Error('Invalid project directory');
    if (paths !== undefined && (!Array.isArray(paths) || !paths.every(path => typeof path === 'string'))) {
      throw new Error('Invalid worktree list');
    }
    await knownRepository(directory);
    return service.removeWorktrees(directory, paths);
  });
  ipcMain.handle(IPC_CHANNELS.chatRevealWorktree, async (_event, directory: unknown, path: unknown) => {
    if (typeof directory !== 'string' || typeof path !== 'string') throw new Error('Invalid worktree');
    await knownRepository(directory);
    return service.revealWorktree(directory, path, listed => shell.showItemInFolder(listed));
  });
  // Looked up by session id, so the renderer can only reveal a folder a stored session already works in.
  ipcMain.handle(IPC_CHANNELS.chatRevealSessionFolder, async (_event, sessionId: unknown) => {
    if (typeof sessionId !== 'string') throw new Error('Invalid session');
    const folder = (await store.get(sessionId))?.project?.workingDirectory;
    if (!folder) return false;
    const isFolder = await stat(folder).then(
      info => info.isDirectory(),
      () => false
    );
    if (isFolder) shell.showItemInFolder(folder);
    return isFolder;
  });
  const isKnownSession = (sessionId: string) =>
    store.get(sessionId).then(
      session => session !== null,
      () => false
    );
  registerSidebarIpc(ipcMain, sidebarSections, isKnownSession);
  registerComposerDraftsIpc(ipcMain, composerDrafts, composerDraftsLoaded, isKnownSession);
  ipcMain.handle(IPC_CHANNELS.chatSuggestNextPrompt, (_event, sessionId: string, model: unknown) =>
    service.suggestNextPrompt(sessionId, typeof model === 'string' && model ? model : null)
  );
  ipcMain.handle(IPC_CHANNELS.chatGetRunSpend, (_event, rootSessionId: unknown) =>
    typeof rootSessionId === 'string' ? service.getRunSpend(rootSessionId) : { status: 'unattributed' }
  );
  ipcMain.handle(IPC_CHANNELS.chatGetHeldRelays, (_event, sessionId: string) => service.heldRelaysFor(sessionId));
  ipcMain.handle(IPC_CHANNELS.chatResolveHeldRelay, (_event, sessionId: string, heldId: string, deliver: boolean) =>
    service.resolveHeldRelay(sessionId, heldId, deliver === true)
  );
  ipcMain.handle(IPC_CHANNELS.chatStartSpawnSuggestion, (_event, request: StartSpawnSuggestionRequest) =>
    service.startSpawnSuggestion(request)
  );
  ipcMain.handle(IPC_CHANNELS.chatStartSideChat, (_event, request: StartSideChatRequest) =>
    service.startSideChat(request)
  );
  ipcMain.handle(IPC_CHANNELS.chatDismissSpawnSuggestion, (_event, sessionId: string, suggestionId: string) =>
    service.dismissSpawnSuggestion(sessionId, suggestionId)
  );
  // The menu-bar item and mini Tavern (main/watch) answer approvals through the returned
  // `respondToApproval`; the app's own cards go through the host server's request/respond.
  const respondToApproval = (approvalId: string, answer: ChatApprovalAnswer) =>
    runtime.respondToApproval(approvalId, answer);

  registerImageMenuIpc(ipcMain, {
    media,
    attachments,
    readFile: path => readFile(path),
    // Decoded from the bytes, not the path: attachment files carry no extension to decode by.
    // Re-encoded as PNG, the one image type every platform clipboard takes.
    copyImage: async bytes => {
      const image = nativeImage.createFromBuffer(bytes);
      if (image.isEmpty()) return false;
      const png = image.toPNG();
      await clipboard.write([new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })]);
      return true;
    },
    copyText: text => clipboard.writeText(text),
    pickSavePath: async (sender, options) => {
      const window = BrowserWindow.fromWebContents(sender);
      const picked = await (window ? dialog.showSaveDialog(window, options) : dialog.showSaveDialog(options));
      return picked.canceled || !picked.filePath ? null : picked.filePath;
    },
    copyFile: (from, to) => copyFile(from, to),
    reveal: path => shell.showItemInFolder(path),
    downloadsDirectory: () => app.getPath('downloads'),
  });

  registerFilePathLinkIpc(ipcMain, {
    scopeFor: sessionId => service.fileLinkScope(sessionId),
    protectedPaths: () => protection.tool.paths(),
    home,
    stat: path => stat(path),
    openPath: path => shell.openPath(path),
    reveal: path => shell.showItemInFolder(path),
    copyText: async text => clipboard.writeText(text),
  });

  registerSessionExportIpc(ipcMain, {
    sessions: store,
    pickSavePath: async (sender, options) => {
      const window = BrowserWindow.fromWebContents(sender);
      const picked = await (window ? dialog.showSaveDialog(window, options) : dialog.showSaveDialog(options));
      return picked.canceled || !picked.filePath ? null : picked.filePath;
    },
    writeFile: (path, content) =>
      typeof content === 'string' ? writeFile(path, content, 'utf8') : writeFile(path, content),
    downloadsDirectory: () => app.getPath('downloads'),
    reveal: path => shell.showItemInFolder(path),
    logError: (message, error) => logger.error(message, error),
  });

  registerLocalDataExportIpc(ipcMain, {
    sessions: store,
    attachments,
    media,
    userData,
    pickFolder: sender => pickDirectory(sender),
  });

  const artifactCompiler = new ArtifactCompiler(() => createCompileWorker({}));
  ipcMain.handle(IPC_CHANNELS.artifactsCompile, (_event, request: unknown) => artifactCompiler.compile(request));
  ipcMain.handle(IPC_CHANNELS.chatListArtifacts, (_event, query: unknown) => artifactLibrary.list(query));
  ipcMain.handle(IPC_CHANNELS.chatArtifactCounts, (_event, query: unknown) => artifactLibrary.counts(query));
  ipcMain.handle(IPC_CHANNELS.chatRenameArtifact, (_event, artifactId: unknown, title: unknown) =>
    artifactLibrary.rename(artifactId, title)
  );
  ipcMain.handle(IPC_CHANNELS.chatSetArtifactAccess, (_event, change: unknown) => artifactLibrary.setAccess(change));
  ipcMain.handle(IPC_CHANNELS.chatDeleteArtifact, (_event, artifactId: unknown, unpublish: unknown) =>
    artifactLibrary.delete(artifactId, unpublish)
  );
  ipcMain.handle(IPC_CHANNELS.chatUnpublishArtifact, (_event, artifactId: unknown) =>
    artifactLibrary.unpublish(artifactId)
  );
  ipcMain.handle(IPC_CHANNELS.chatDownloadArtifact, (event, artifactId: unknown) =>
    artifactLibrary.download(artifactId, async suggestedName => {
      const window = BrowserWindow.fromWebContents(event.sender);
      const options = { defaultPath: join(app.getPath('downloads'), suggestedName) };
      const picked = await (window ? dialog.showSaveDialog(window, options) : dialog.showSaveDialog(options));
      return picked.canceled || !picked.filePath ? null : picked.filePath;
    })
  );
  ipcMain.handle(IPC_CHANNELS.chatReadArtifact, (_event, artifactId: string) => artifactLibrary.read(artifactId));
  ipcMain.handle(IPC_CHANNELS.chatListArtifactVersions, (_event, artifactId: string) =>
    artifactLibrary.listVersions(artifactId)
  );
  ipcMain.handle(IPC_CHANNELS.chatReadArtifactVersion, (_event, artifactId: string, version: number) =>
    artifactLibrary.readVersion(artifactId, version)
  );
  ipcMain.handle(IPC_CHANNELS.chatReadArtifactThumbnail, (_event, artifactId: string) =>
    artifactLibrary.readThumbnail(artifactId)
  );
  ipcMain.handle(IPC_CHANNELS.chatPublishArtifact, (_event, request: ChatArtifactPublishRequest) =>
    sharePublisher.publish(request)
  );
  ipcMain.handle(IPC_CHANNELS.chatReadArtifactPublishState, (_event, artifactId: string) =>
    sharePublisher.readState(artifactId)
  );

  // Every mutation returns the whole state rather than the one row: a change to one server can
  // move another (a rename frees a name, a removal drops its tools), and a renderer that
  // patched one entry would be showing a list main no longer agrees with.
  const mutate = async (work: () => Promise<McpServersState>): Promise<McpMutationResult> => {
    try {
      return { ok: true, state: await work() };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Could not save that server.' };
    }
  };

  ipcMain.handle(IPC_CHANNELS.mcpGetServers, () => mcp.state());
  ipcMain.handle(IPC_CHANNELS.mcpAddServer, (_event, input: McpServerInput) => mutate(() => mcp.addServer(input)));
  ipcMain.handle(IPC_CHANNELS.mcpUpdateServer, (_event, id: string, input: McpServerInput) =>
    mutate(() => mcp.updateServer(id, input))
  );
  ipcMain.handle(IPC_CHANNELS.mcpRemoveServer, (_event, id: string) => mcp.removeServer(id));
  ipcMain.handle(IPC_CHANNELS.mcpSetServerEnabled, (_event, id: string, enabled: boolean) =>
    mcp.setEnabled(id, enabled)
  );
  ipcMain.handle(IPC_CHANNELS.mcpReconnectServer, async (_event, id: string) => {
    await mcp.disconnect(id);
    await mcp.connect(id);
    return mcp.state();
  });

  modelIpcHandlers(modelViews);
  ipcMain.handle(IPC_CHANNELS.simulatorGetState, () => simulatorView.current());
  ipcMain.handle(IPC_CHANNELS.simulatorListDevices, async () =>
    process.platform === 'darwin' ? (await simulatorDriver.devices()).devices : []
  );
  ipcMain.handle(IPC_CHANNELS.simulatorAttach, (_event, udid: unknown) => {
    if (typeof udid !== 'string' || !udid) throw new Error('No simulator was named.');
    return simulatorView.attach(udid);
  });
  ipcMain.handle(IPC_CHANNELS.simulatorDetach, () => simulatorView.detach());
  ipcMain.handle(IPC_CHANNELS.simulatorInput, (_event, value: unknown) => {
    const input = parsePaneInput(value);
    if (!input) throw new Error('That simulator input is not one the pane sends.');
    return simulatorView.input(input);
  });

  // The view is attached to the window that asked, so the request carries no window id: a
  // second app window asking puts the page in ITS pane, and the first one's pane falls back to
  // its empty state on its next report.
  ipcMain.handle(IPC_CHANNELS.browserSetPane, (event, request: BrowserPaneRequest): BrowserPaneState => {
    const window = BrowserWindow.fromWebContents(event.sender);
    const sessionId = typeof request?.sessionId === 'string' ? request.sessionId : null;
    if (!window) return NO_PAGE;
    return browser.setPane(window, sessionId, paneBounds(request?.bounds));
  });
  ipcMain.handle(IPC_CHANNELS.browserFreezeFrame, (event, request: BrowserFreezeFrameRequest) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || typeof request?.sessionId !== 'string') return null;
    return browser.freezeFrame(window, request.sessionId);
  });

  // The url bar. Its requests name a conversation rather than being implied by the open pane,
  // for the same reason setPane does: a second app window has a pane of its own.
  ipcMain.handle(IPC_CHANNELS.browserNavigate, (_event, request: BrowserNavigateRequest) => {
    if (typeof request?.sessionId !== 'string' || typeof request?.url !== 'string') {
      throw new Error('A conversation and a url are required.');
    }
    return browser.navigate(request.sessionId, request.url);
  });
  ipcMain.handle(IPC_CHANNELS.browserOpenArtifact, (_event, request: BrowserOpenArtifactRequest) => {
    if (
      typeof request?.sessionId !== 'string' ||
      typeof request?.title !== 'string' ||
      typeof request?.content !== 'string' ||
      (request.artifactKey !== undefined && typeof request.artifactKey !== 'string')
    ) {
      throw new Error('A conversation, a title and the artifact content are required.');
    }
    return browser.openArtifact(request.sessionId, request.title, request.content, request.artifactKey);
  });
  ipcMain.handle(IPC_CHANNELS.browserGo, (_event, request: BrowserGoRequest): BrowserPaneState => {
    const actions: readonly BrowserGoAction[] = ['back', 'forward', 'reload'];
    if (typeof request?.sessionId !== 'string' || !actions.includes(request?.action)) {
      throw new Error('A conversation and one of back, forward or reload are required.');
    }
    return browser.go(request.sessionId, request.action);
  });
  ipcMain.handle(IPC_CHANNELS.browserTab, (_event, request: BrowserTabRequest): Promise<BrowserPaneState> => {
    const actions: readonly BrowserTabAction[] = ['new', 'select', 'close'];
    if (typeof request?.sessionId !== 'string' || !actions.includes(request?.action)) {
      throw new Error('A conversation and one of new, select or close are required.');
    }
    const tabId = typeof request.tabId === 'number' && Number.isInteger(request.tabId) ? request.tabId : undefined;
    return browser.tab(request.sessionId, request.action, tabId);
  });

  /**
   * Importing the user's own Chrome cookies.
   *
   * Every one of these answers a click in the pane's menu. None of them is reachable from a
   * tool, and the sites an import reads come from the request the chooser built out of the
   * user's own Chrome profile - never from the open page, a reply, or anything the model said.
   */
  const cookieSessionId = (sessionId: unknown): string => {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('A conversation is required.');
    return sessionId;
  };
  const cookieProfile = (profile: BrowserCookieProfile) => {
    if (!isCookieRetention(profile?.retention)) throw new Error('A cookie retention mode is required.');
    return browser.cookiesFor(cookieSessionId(profile.sessionId), profile.retention);
  };
  ipcMain.handle(IPC_CHANNELS.browserCookiesGetState, (_event, sessionId: unknown) =>
    browser.cookieState(cookieSessionId(sessionId))
  );
  ipcMain.handle(IPC_CHANNELS.browserCookiesSetRetention, (_event, retention: unknown) => {
    if (!isCookieRetention(retention)) throw new Error('Choose a valid cookie retention mode.');
    return browser.setCookieRetention(retention);
  });
  ipcMain.handle(IPC_CHANNELS.browserCookiesListProfiles, (_event, sessionId: unknown) =>
    browser.cookiesFor(cookieSessionId(sessionId)).profiles()
  );
  ipcMain.handle(IPC_CHANNELS.browserCookiesListHosts, (_event, sessionId: unknown, profileDir: unknown) =>
    browser.cookiesFor(cookieSessionId(sessionId)).hosts(typeof profileDir === 'string' ? profileDir : '')
  );
  ipcMain.handle(
    IPC_CHANNELS.browserCookiesImport,
    (_event, profile: BrowserCookieProfile, request: CookieImportRequest) => {
      const hosts = Array.isArray(request?.hosts) ? request.hosts.filter(host => typeof host === 'string') : [];
      return cookieProfile(profile).importSites(
        typeof request?.profileDir === 'string' ? request.profileDir : '',
        hosts
      );
    }
  );
  ipcMain.handle(IPC_CHANNELS.browserCookiesForget, (_event, profile: BrowserCookieProfile, host: unknown) =>
    cookieProfile(profile).forget(typeof host === 'string' ? host : '')
  );
  ipcMain.handle(IPC_CHANNELS.browserCookiesClear, (_event, profile: BrowserCookieProfile) =>
    cookieProfile(profile).clear()
  );

  ipcMain.handle(IPC_CHANNELS.toolsGetAccess, async () => ({ roots: await access.list() }));
  // The picker is the ONLY way a root is added. Keeping the grant behind an OS dialog the user
  // drives is what stops a crafted prompt from widening the tools' reach on its own.
  ipcMain.handle(IPC_CHANNELS.toolsGrantAccess, async event => {
    const window = BrowserWindow.fromWebContents(event.sender);
    const options = { properties: ['openDirectory' as const], defaultPath: pickerStart() };
    const picked = await (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options));
    if (picked.canceled || picked.filePaths.length === 0) return { roots: await access.list() };
    await capabilitiesReady;
    const roots = await access.grant(picked.filePaths[0]);
    service.refreshAccessScopes();
    return completeCapabilityMutation(
      { roots },
      async () => {
        const active = (await capabilityLedger.state()).grants.filter(
          grant =>
            !grant.revokedAt &&
            grant.subject.kind === 'desktop-user' &&
            grant.capability === 'files' &&
            grant.scope.kind === 'path'
        );
        await capabilityLedger.revokeMatching(
          grant =>
            grant.subject.kind === 'desktop-user' &&
            grant.capability === 'files' &&
            grant.scope.kind === 'path' &&
            !roots.includes(grant.scope.value)
        );
        for (const root of roots) {
          if (active.some(grant => grant.scope.kind === 'path' && grant.scope.value === root)) continue;
          await capabilityLedger.grant({
            subject: { kind: 'desktop-user' },
            capability: 'files',
            scope: { kind: 'path', value: root },
            source: 'folder-picker',
          });
        }
      },
      logger
    );
  });
  ipcMain.handle(IPC_CHANNELS.toolsRevokeAccess, async (_event, root: string) => {
    await capabilitiesReady;
    const roots = await access.revoke(root);
    service.refreshAccessScopes();
    return completeCapabilityMutation(
      { roots },
      async () => {
        await capabilityLedger.revokeMatching(
          grant =>
            grant.subject.kind === 'desktop-user' &&
            grant.capability === 'files' &&
            grant.scope.kind === 'path' &&
            grant.scope.value === resolve(root)
        );
      },
      logger
    );
  });

  ipcMain.handle(IPC_CHANNELS.chatListVideoJobs, (_event, sessionId: string) => videoJobs.list(sessionId));
  ipcMain.handle(IPC_CHANNELS.chatCancelVideoJob, (_event, sessionId: string, jobId: string) =>
    videoJobs.cancel(sessionId, jobId)
  );
  ipcMain.handle(IPC_CHANNELS.chatRecheckVideoJob, (_event, sessionId: string, jobId: string) =>
    videoJobs.recheck(sessionId, jobId)
  );
  // Open and Save act on the local copy only, resolved by job id: nothing the renderer passes
  // names a path, so neither can be pointed at another file.
  ipcMain.handle(IPC_CHANNELS.chatOpenVideo, async (_event, sessionId: string, jobId: string) => {
    const file = await videoJobs.localFile(sessionId, jobId);
    if (file) await shell.openPath(file.path);
  });
  ipcMain.handle(IPC_CHANNELS.chatSaveVideo, async (event, sessionId: string, jobId: string) => {
    const file = await videoJobs.localFile(sessionId, jobId);
    if (!file) return false;
    const extension = file.mimeType === 'video/webm' ? 'webm' : 'mp4';
    const options = {
      defaultPath: join(app.getPath('downloads'), `video-${jobId}.${extension}`),
      filters: [{ name: 'Video', extensions: [extension] }],
    };
    const window = BrowserWindow.fromWebContents(event.sender);
    const picked = await (window ? dialog.showSaveDialog(window, options) : dialog.showSaveDialog(options));
    if (picked.canceled || !picked.filePath) return false;
    await copyFile(file.path, picked.filePath);
    return true;
  });
  // The link is copied here rather than returned, so a signed storage URL never enters the renderer.
  ipcMain.handle(IPC_CHANNELS.chatCopyVideoLink, async (_event, sessionId: string, jobId: string) => {
    const link = await videoJobs.freshLink(sessionId, jobId);
    if (!link.ok) return link;
    clipboard.writeText(link.url);
    return { ok: true, expiresAt: link.expiresAt };
  });

  const claudeImport = registerClaudeImport(ipcMain, {
    home,
    userData,
    store,
    attachments,
    scopeKey: accountScopeKey,
    pickModel: () => service.modelForNewSession().catch(() => undefined),
    webChatModels: async () => {
      const catalog = await service.listWebChatModels().catch(() => null);
      if (!catalog || catalog.error) return null;
      return catalog.models.filter(model => !model.unavailable).map(model => model.id);
    },
    listSessions: () => store.list(),
    deleteImported: async (sessionId, scopeKey) => {
      const outcome = await service.deleteImportedSession(sessionId, scopeKey);
      if (outcome === 'removed') await pullRequests.forget(sessionId);
      return outcome;
    },
    send,
    logger,
    onWebSyncPass: () => void projectCatalog.refresh(),
    webApi: () => auth.getApiClient(),
    notebookApi: () => auth.getApiClient(),
    isReplying: sessionId => service.isReplying(sessionId),
    live: {
      api: () => auth.getApiClient(),
      createSocket: openRuntimeSocket,
      authExpiresAt: () => auth.accessTokenExpiresAt(),
    },
  });

  registerWebParts(ipcMain, {
    api: () => auth.getApiClient(),
    fetchBytes: fetchSignedBytes,
    media,
    store,
    openExternal: url => {
      if (isExternallyOpenable(url)) void shell.openExternal(url);
    },
  });

  return {
    service,
    host: { server: host.server, logger },
    permissions,
    background,
    mcp,
    browser,
    simulatorView,
    modelViews,
    pullRequests,
    composerDrafts,
    claudeImport,
    spareWorktrees,
    modelServers,
    stopModelServers: () => {
      lateReload.stop();
      modelServers.stop();
    },
    stopLocalServers: () => modelServers.stopLocalServers(),
    localContext,
    modelSettings,
    capabilityLedger,
    respondToApproval,
    store,
  };
}

export { ChatService } from './ChatService';
export { BackgroundProcessRegistry } from './tools/BackgroundProcessRegistry';
