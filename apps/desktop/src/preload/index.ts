import type { RolePolicy } from '@shared/orchestration';
import type { WebProjectsState } from '@shared/webProjects';
import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { AttentionNotice, AttentionOpenEvent, NotifyScope } from '@shared/attention';
import type { AppMenuAction, RendererErrorReport } from '@shared/appShell';
import type { SpawnLocation } from '@shared/spawnLocation';
import type { LocalContextSetting } from '@shared/localContextSetting';
import type { AccountSelection } from '@shared/account';
import type { BobComparisonChangedEvent, BobRunChangedEvent } from '@shared/bob';
import type { SlackConnectorState } from '@shared/connectors';
import type { TownChord, TownLiveEvent } from '@shared/town';
import type { AccountPage, AuthState, EnvironmentSelection } from '@shared/auth';
import type { InstalledAppInstallRequest, InstalledAppsSnapshot } from '@shared/installedApps';
import type {
  ChatArtifactPublishProgress,
  ChatArtifactCountsQuery,
  ChatArtifactListQuery,
  ChatArtifactPublishRequest,
  ChatAttachmentInput,
  ChatFilePathAction,
  ChatImageAction,
  ChatImageRef,
  ChatSessionExportFormat,
  OrchestratorLabel,
  SandboxNetworkListScope,
  StartSpawnSuggestionRequest,
  StartSideChatRequest,
  UpdateProjectRequest,
} from '@shared/chat';
import type { HostNotificationDelivery } from '@shared/hostBridge';
import type { HostEntry, HostInstallProgressEvent, ManualHostAddState } from '@shared/hostConnection';
import type { ClaudeImportState } from '@shared/claudeImport';
import type { DevLogRecord } from '@shared/devLog';
import type { OrchestrateMiniPayload } from '@shared/orchestrateMini';
import type { WatchPreferences, WatchPreferencesPatch } from '@shared/watch';
import type { ModelSettings } from '@shared/modelSettings';
import type { McpServerInput, McpServersState } from '@shared/mcp';
import type {
  ModelServerAddInput,
  ModelServerLaunchAction,
  ModelServerProbeInput,
  ModelServerUpdateInput,
  ModelServerView,
} from '@shared/modelServers';
import type { HfTokenStatus, HubSearchRequest, ModelPull, ModelPullRequest } from '@shared/models';
import {
  IPC_CHANNELS,
  type ArchiveQuestion,
  type BrowserFreezeFrameRequest,
  type BrowserGoRequest,
  type BrowserNavigateRequest,
  type BrowserOpenArtifactRequest,
  type BrowserPageStateEvent,
  type BrowserPaneRequest,
  type BrowserTabRequest,
  type CreateSessionRequest,
  type DesktopApi,
} from '@shared/ipc';
import type { PrBarState, PrOption, PrSummaryEvent } from '@shared/pullRequest';
import type { PrDefaultKey } from '@shared/prAutomationDefaults';
import type { ReviewRecordEvent } from '@shared/reviewStatus';
import type { TerminalCreateRequest, TerminalDataEvent, TerminalsChangedEvent } from '@shared/terminal';
import type { SkinSummary, SoundPackSummary } from '@shared/mods';
import type { UpdateState } from '@shared/update';
import type { UsageWindowId } from '@shared/usage';
import type { AmbientGlowChoice } from '@shared/appearance';
import type { FleetState } from '@shared/fleet';
import type { ModelCaptureRequestEvent, ModelStateUpdate, ModelVersionsUpdate } from '@shared/model3d';
import type { SimulatorFrame, SimulatorPaneInput, SimulatorViewState } from '@shared/simulator';

// Written out one method per channel rather than a generic invoke(channel, ...args)
// passthrough: a passthrough would let renderer code reach every handler main ever
// registers, which defeats the point of keeping the auth handlers out of its reach.
const api: DesktopApi = {
  // The one bridge that names a method in an argument, and still not a passthrough: main
  // answers only the host protocol's methods, each with its params checked by its schema.
  host: {
    request: (hostId, method, params) => ipcRenderer.invoke(IPC_CHANNELS.hostRequest, hostId, method, params),
    onNotification: listener => {
      const handler = (_event: unknown, delivery: HostNotificationDelivery) => listener(delivery);
      ipcRenderer.on(IPC_CHANNELS.hostNotification, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.hostNotification, handler);
    },
    list: () => ipcRenderer.invoke(IPC_CHANNELS.hostList),
    onStateChanged: listener => {
      const handler = (_event: unknown, hosts: HostEntry[]) => listener(hosts);
      ipcRenderer.on(IPC_CHANNELS.hostStateChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.hostStateChanged, handler);
    },
    connect: hostId => ipcRenderer.invoke(IPC_CHANNELS.hostConnect, hostId),
    disconnect: hostId => ipcRenderer.invoke(IPC_CHANNELS.hostDisconnect, hostId),
    remove: hostId => ipcRenderer.invoke(IPC_CHANNELS.hostRemove, hostId),
    sshAliases: () => ipcRenderer.invoke(IPC_CHANNELS.hostSshAliases),
    describeSshAliases: () => ipcRenderer.invoke(IPC_CHANNELS.hostSshDescribeAll),
    addSshHost: alias => ipcRenderer.invoke(IPC_CHANNELS.hostSshAdd, alias),
    sshHostRoutes: () => ipcRenderer.invoke(IPC_CHANNELS.hostSshRoutes),
    addManualSshHost: input => ipcRenderer.invoke(IPC_CHANNELS.hostSshManualAdd, input),
    cancelManualSshHost: () => ipcRenderer.invoke(IPC_CHANNELS.hostSshManualCancel),
    confirmManualSshHostKey: fingerprint => ipcRenderer.invoke(IPC_CHANNELS.hostSshManualConfirmKey, fingerprint),
    reviewSshHostKey: hostId => ipcRenderer.invoke(IPC_CHANNELS.hostSshReviewKey, hostId),
    trustSshHostKey: (hostId, fingerprint) => ipcRenderer.invoke(IPC_CHANNELS.hostSshTrustKey, hostId, fingerprint),
    onManualSshHostAdd: listener => {
      // Main sends whole states with a growing revision, so the snapshot and the events can arrive in either order.
      let latest = -1;
      const deliver = (state: ManualHostAddState) => {
        if (state.revision <= latest) return;
        latest = state.revision;
        listener(state);
      };
      const handler = (_event: unknown, state: ManualHostAddState) => deliver(state);
      let live = true;
      ipcRenderer.on(IPC_CHANNELS.hostSshManualChanged, handler);
      ipcRenderer
        .invoke(IPC_CHANNELS.hostSshManualState)
        .then((state: ManualHostAddState) => live && deliver(state))
        .catch((error: unknown) => console.warn('Could not read the host being added', error));
      return () => {
        live = false;
        ipcRenderer.removeListener(IPC_CHANNELS.hostSshManualChanged, handler);
      };
    },
    install: hostId => ipcRenderer.invoke(IPC_CHANNELS.hostInstall, hostId),
    update: (hostId, options) => ipcRenderer.invoke(IPC_CHANNELS.hostUpdate, hostId, options),
    uninstall: (hostId, options) => ipcRenderer.invoke(IPC_CHANNELS.hostUninstall, hostId, options),
    onInstallProgress: (listener, onSnapshot) => {
      const handler = (_event: unknown, progress: HostInstallProgressEvent) => listener(progress);
      let live = true;
      ipcRenderer.on(IPC_CHANNELS.hostInstallProgress, handler);
      // Main replies after every step it sent before computing the snapshot, and sends later steps after it.
      ipcRenderer
        .invoke(IPC_CHANNELS.hostInstallProgressReplay)
        .then((unfinished: HostInstallProgressEvent[]) => live && onSnapshot(unfinished))
        .catch((error: unknown) => console.warn('Could not read install progress', error));
      return () => {
        live = false;
        ipcRenderer.removeListener(IPC_CHANNELS.hostInstallProgress, handler);
      };
    },
  },
  library: {
    page: request => ipcRenderer.invoke(IPC_CHANNELS.libraryPage, request),
    media: ref => ipcRenderer.invoke(IPC_CHANNELS.libraryMedia, ref),
    locate: ref => ipcRenderer.invoke(IPC_CHANNELS.libraryLocate, ref),
  },
  accountFiles: {
    list: request => ipcRenderer.invoke(IPC_CHANNELS.accountFilesList, request),
    get: id => ipcRenderer.invoke(IPC_CHANNELS.accountFilesGet, id),
    preview: id => ipcRenderer.invoke(IPC_CHANNELS.accountFilesPreview, id),
    rename: request => ipcRenderer.invoke(IPC_CHANNELS.accountFilesRename, request),
    delete: id => ipcRenderer.invoke(IPC_CHANNELS.accountFilesDelete, id),
    bulkDelete: ids => ipcRenderer.invoke(IPC_CHANNELS.accountFilesBulkDelete, ids),
    download: id => ipcRenderer.invoke(IPC_CHANNELS.accountFilesDownload, id),
    downloadMany: ids => ipcRenderer.invoke(IPC_CHANNELS.accountFilesDownloadMany, ids),
    reveal: path => ipcRenderer.invoke(IPC_CHANNELS.accountFilesReveal, path),
    open: id => ipcRenderer.invoke(IPC_CHANNELS.accountFilesOpen, id),
    upload: inputs => ipcRenderer.invoke(IPC_CHANNELS.accountFilesUpload, inputs),
    cancelUpload: uploadId => ipcRenderer.invoke(IPC_CHANNELS.accountFilesCancelUpload, uploadId),
    onUploadProgress: listener => {
      const handler = (_event: unknown, progress: Parameters<typeof listener>[0]) => listener(progress);
      ipcRenderer.on(IPC_CHANNELS.accountFilesUploadProgress, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.accountFilesUploadProgress, handler);
    },
  },
  dictation: {
    requestAccess: () => ipcRenderer.invoke(IPC_CHANNELS.dictationRequestAccess),
    openSettings: () => ipcRenderer.invoke(IPC_CHANNELS.dictationOpenSettings),
    transcribe: request => ipcRenderer.invoke(IPC_CHANNELS.dictationTranscribe, request),
  },
  connectors: {
    slack: {
      getState: () => ipcRenderer.invoke(IPC_CHANNELS.slackConnectorGetState),
      refresh: () => ipcRenderer.invoke(IPC_CHANNELS.slackConnectorRefresh),
      connect: () => ipcRenderer.invoke(IPC_CHANNELS.slackConnectorConnect),
      reopen: () => ipcRenderer.invoke(IPC_CHANNELS.slackConnectorReopen),
      cancel: () => ipcRenderer.invoke(IPC_CHANNELS.slackConnectorCancel),
      disconnect: () => ipcRenderer.invoke(IPC_CHANNELS.slackConnectorDisconnect),
      removeLink: () => ipcRenderer.invoke(IPC_CHANNELS.slackConnectorRemoveLink),
      onChanged: listener => {
        const handler = (_event: unknown, state: SlackConnectorState) => listener(state);
        ipcRenderer.on(IPC_CHANNELS.slackConnectorChanged, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.slackConnectorChanged, handler);
      },
    },
  },
  town: {
    availability: () => ipcRenderer.invoke(IPC_CHANNELS.townAvailability),
    prepare: () => ipcRenderer.invoke(IPC_CHANNELS.townPrepare),
    download: offerId => ipcRenderer.invoke(IPC_CHANNELS.townDownload, offerId),
    request: (viewId, request) => ipcRenderer.invoke(IPC_CHANNELS.townRequest, viewId, request),
    portrait: (viewId, login) => ipcRenderer.invoke(IPC_CHANNELS.townPortrait, viewId, login),
    openExternal: (viewId, url) => ipcRenderer.invoke(IPC_CHANNELS.townOpenExternal, viewId, url),
    setVisible: (viewId, visible) => ipcRenderer.invoke(IPC_CHANNELS.townSetVisible, viewId, visible),
    onLive: listener => {
      const handler = (_event: unknown, viewId: string, event: TownLiveEvent) => listener(viewId, event);
      ipcRenderer.on(IPC_CHANNELS.townLive, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.townLive, handler);
    },
    onChord: listener => {
      const handler = (_event: unknown, chord: TownChord) => listener(chord);
      ipcRenderer.on(IPC_CHANNELS.townChord, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.townChord, handler);
    },
  },
  bob: {
    cookies: {
      state: () => ipcRenderer.invoke(IPC_CHANNELS.bobCookiesState),
      profiles: () => ipcRenderer.invoke(IPC_CHANNELS.bobCookiesProfiles),
      hosts: request => ipcRenderer.invoke(IPC_CHANNELS.bobCookiesHosts, request),
      importSites: request => ipcRenderer.invoke(IPC_CHANNELS.bobCookiesImport, request),
      forget: request => ipcRenderer.invoke(IPC_CHANNELS.bobCookiesForget, request),
      clear: () => ipcRenderer.invoke(IPC_CHANNELS.bobCookiesClear),
      usesImportedCookies: request => ipcRenderer.invoke(IPC_CHANNELS.bobCookiesUsesImported, request),
    },
    availability: () => ipcRenderer.invoke(IPC_CHANNELS.bobAvailability),
    start: request => ipcRenderer.invoke(IPC_CHANNELS.bobStart, request),
    read: runId => ipcRenderer.invoke(IPC_CHANNELS.bobRead, runId),
    quota: request => ipcRenderer.invoke(IPC_CHANNELS.bobQuota, request),
    screenshot: request => ipcRenderer.invoke(IPC_CHANNELS.bobScreenshot, request),
    report: runId => ipcRenderer.invoke(IPC_CHANNELS.bobReport, runId),
    rechecks: runId => ipcRenderer.invoke(IPC_CHANNELS.bobRechecks, runId),
    recheck: request => ipcRenderer.invoke(IPC_CHANNELS.bobRecheck, request),
    publishReport: runId => ipcRenderer.invoke(IPC_CHANNELS.bobPublishReport, runId),
    publishComparison: comparisonId => ipcRenderer.invoke(IPC_CHANNELS.bobPublishComparison, comparisonId),
    downloadReport: runId => ipcRenderer.invoke(IPC_CHANNELS.bobDownloadReport, runId),
    watch: runId => ipcRenderer.invoke(IPC_CHANNELS.bobWatch, runId),
    unwatch: runId => ipcRenderer.invoke(IPC_CHANNELS.bobUnwatch, runId),
    panels: () => ipcRenderer.invoke(IPC_CHANNELS.bobPanels),
    savePanel: request => ipcRenderer.invoke(IPC_CHANNELS.bobSavePanel, request),
    deletePanel: request => ipcRenderer.invoke(IPC_CHANNELS.bobDeletePanel, request),
    readers: () => ipcRenderer.invoke(IPC_CHANNELS.bobReaders),
    saveReader: request => ipcRenderer.invoke(IPC_CHANNELS.bobSaveReader, request),
    deleteReader: request => ipcRenderer.invoke(IPC_CHANNELS.bobDeleteReader, request),
    classify: request => ipcRenderer.invoke(IPC_CHANNELS.bobClassify, request),
    history: request => ipcRenderer.invoke(IPC_CHANNELS.bobHistory, request),
    updateRun: update => ipcRenderer.invoke(IPC_CHANNELS.bobUpdateRun, update),
    deleteRun: id => ipcRenderer.invoke(IPC_CHANNELS.bobDeleteRun, id),
    onRunChanged: listener => {
      const handler = (_event: unknown, event: BobRunChangedEvent) => listener(event);
      ipcRenderer.on(IPC_CHANNELS.bobRunChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.bobRunChanged, handler);
    },
    compareStart: request => ipcRenderer.invoke(IPC_CHANNELS.bobCompareStart, request),
    compareRead: comparisonId => ipcRenderer.invoke(IPC_CHANNELS.bobCompareRead, comparisonId),
    compareCandidates: runId => ipcRenderer.invoke(IPC_CHANNELS.bobCompareCandidates, runId),
    compareWatch: comparisonId => ipcRenderer.invoke(IPC_CHANNELS.bobCompareWatch, comparisonId),
    compareUnwatch: comparisonId => ipcRenderer.invoke(IPC_CHANNELS.bobCompareUnwatch, comparisonId),
    onComparisonChanged: listener => {
      const handler = (_event: unknown, event: BobComparisonChangedEvent) => listener(event);
      ipcRenderer.on(IPC_CHANNELS.bobComparisonChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.bobComparisonChanged, handler);
    },
  },
  productions: {
    list: request => ipcRenderer.invoke(IPC_CHANNELS.productionsList, request),
    get: ref => ipcRenderer.invoke(IPC_CHANNELS.productionsGet, ref),
    create: request => ipcRenderer.invoke(IPC_CHANNELS.productionsCreate, request),
    remove: ref => ipcRenderer.invoke(IPC_CHANNELS.productionsDelete, ref),
    poster: ref => ipcRenderer.invoke(IPC_CHANNELS.productionsPoster, ref),
    rename: request => ipcRenderer.invoke(IPC_CHANNELS.productionsRename, request),
    reorder: request => ipcRenderer.invoke(IPC_CHANNELS.productionsReorder, request),
    renders: ref => ipcRenderer.invoke(IPC_CHANNELS.productionsRenders, ref),
    render: request => ipcRenderer.invoke(IPC_CHANNELS.productionsRender, request),
    media: ref => ipcRenderer.invoke(IPC_CHANNELS.productionsMedia, ref),
    reveal: ref => ipcRenderer.invoke(IPC_CHANNELS.productionsReveal, ref),
    cancelLocalExport: ref => ipcRenderer.invoke(IPC_CHANNELS.productionsCancelLocalExport, ref),
    revealLocalExport: ref => ipcRenderer.invoke(IPC_CHANNELS.productionsRevealLocalExport, ref),
    saveLocalExport: ref => ipcRenderer.invoke(IPC_CHANNELS.productionsSaveLocalExport, ref),
    onLocalExportChanged: listener => {
      const handler = (_event: unknown, event: Parameters<typeof listener>[0]) => listener(event);
      ipcRenderer.on(IPC_CHANNELS.productionsLocalExportChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.productionsLocalExportChanged, handler);
    },
    updateBrief: request => ipcRenderer.invoke(IPC_CHANNELS.productionsUpdateBrief, request),
    updateBrandKit: request => ipcRenderer.invoke(IPC_CHANNELS.productionsUpdateBrandKit, request),
    libraryImages: request => ipcRenderer.invoke(IPC_CHANNELS.productionsLibraryImages, request),
    uploadImage: () => ipcRenderer.invoke(IPC_CHANNELS.productionsUploadImage),
    addContext: request => ipcRenderer.invoke(IPC_CHANNELS.productionsAddContext, request),
    clearLinkedFolder: ref => ipcRenderer.invoke(IPC_CHANNELS.productionsClearLinkedFolder, ref),
    linkedFolder: ref => ipcRenderer.invoke(IPC_CHANNELS.productionsLinkedFolder, ref),
    projectScan: ref => ipcRenderer.invoke(IPC_CHANNELS.productionsProjectScan, ref),
    importProject: request => ipcRenderer.invoke(IPC_CHANNELS.productionsImportProject, request),
    projectScreens: ref => ipcRenderer.invoke(IPC_CHANNELS.productionsProjectScreens, ref),
    image: ref => ipcRenderer.invoke(IPC_CHANNELS.productionsImage, ref),
    editor: ref => ipcRenderer.invoke(IPC_CHANNELS.productionsEditor, ref),
    saveTimeline: request => ipcRenderer.invoke(IPC_CHANNELS.productionsSaveTimeline, request),
    saveShots: request => ipcRenderer.invoke(IPC_CHANNELS.productionsSaveShots, request),
    action: request => ipcRenderer.invoke(IPC_CHANNELS.productionsAction, request),
    variation: request => ipcRenderer.invoke(IPC_CHANNELS.productionsVariation, request),
    asset: ref => ipcRenderer.invoke(IPC_CHANNELS.productionsAsset, ref),
    speechScript: ref => ipcRenderer.invoke(IPC_CHANNELS.productionsSpeechScript, ref),
    onChanged: listener => {
      const handler = (_event: unknown, event: Parameters<typeof listener>[0]) => listener(event);
      ipcRenderer.on(IPC_CHANNELS.productionsChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.productionsChanged, handler);
    },
  },
  productionDirect: {
    state: ref => ipcRenderer.invoke(IPC_CHANNELS.productionsDirectState, ref),
    start: request => ipcRenderer.invoke(IPC_CHANNELS.productionsDirectStart, request),
    save: request => ipcRenderer.invoke(IPC_CHANNELS.productionsDirectSave, request),
  },
  studio: {
    get: sessionId => ipcRenderer.invoke(IPC_CHANNELS.studioGet, sessionId),
    page: request => ipcRenderer.invoke(IPC_CHANNELS.studioPage, request),
    jobAction: request => ipcRenderer.invoke(IPC_CHANNELS.studioJobAction, request),
    prepare: draft => ipcRenderer.invoke(IPC_CHANNELS.studioPrepare, draft),
    create: request => ipcRenderer.invoke(IPC_CHANNELS.studioCreate, request),
    pickFiles: sessionId => ipcRenderer.invoke(IPC_CHANNELS.studioPickFiles, sessionId),
    uploadReference: sessionId => ipcRenderer.invoke(IPC_CHANNELS.studioUploadReference, sessionId),
    assetAction: request => ipcRenderer.invoke(IPC_CHANNELS.studioAssetAction, request),
    onChanged: listener => {
      const handler = (_event: unknown, event: Parameters<typeof listener>[0]) => listener(event);
      ipcRenderer.on(IPC_CHANNELS.studioChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.studioChanged, handler);
    },
  },
  getAppInfo: () => ipcRenderer.invoke(IPC_CHANNELS.getAppInfo),
  appMenu: {
    onAction: listener => {
      const handler = (_event: unknown, action: AppMenuAction) => listener(action);
      ipcRenderer.on(IPC_CHANNELS.appMenuAction, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.appMenuAction, handler);
    },
    takePending: () => ipcRenderer.invoke(IPC_CHANNELS.appMenuTakePending),
  },
  reportRendererError: (report: RendererErrorReport) => ipcRenderer.invoke(IPC_CHANNELS.rendererReportError, report),
  setTheme: (mode, backgroundColor) => ipcRenderer.invoke(IPC_CHANNELS.setTheme, mode, backgroundColor),
  skins: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.skinsList),
    onChanged: listener => {
      const handler = (_event: unknown, skins: SkinSummary[]) => listener(skins);
      ipcRenderer.on(IPC_CHANNELS.skinsChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.skinsChanged, handler);
    },
  },
  soundPacks: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.soundPacksList),
    onChanged: listener => {
      const handler = (_event: unknown, packs: SoundPackSummary[]) => listener(packs);
      ipcRenderer.on(IPC_CHANNELS.soundPacksChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.soundPacksChanged, handler);
    },
  },
  update: {
    getState: () => ipcRenderer.invoke(IPC_CHANNELS.updateGetState),
    check: () => ipcRenderer.invoke(IPC_CHANNELS.updateCheck),
    download: () => ipcRenderer.invoke(IPC_CHANNELS.updateDownload),
    dismiss: (version: string) => ipcRenderer.invoke(IPC_CHANNELS.updateDismiss, version),
    install: (force: boolean) => ipcRenderer.invoke(IPC_CHANNELS.updateInstall, force),
    onStateChanged: listener => {
      const handler = (_event: unknown, state: UpdateState) => listener(state);
      ipcRenderer.on(IPC_CHANNELS.updateStateChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.updateStateChanged, handler);
    },
  },
  whatsNew: {
    getLaunchInfo: () => ipcRenderer.invoke(IPC_CHANNELS.whatsNewGetLaunchInfo),
    markSeen: (version: string) => ipcRenderer.invoke(IPC_CHANNELS.whatsNewMarkSeen, version),
  },
  models: {
    getStatus: (serverId?: string) => ipcRenderer.invoke(IPC_CHANNELS.modelsGetStatus, serverId),
    listInstalled: (serverId?: string) => ipcRenderer.invoke(IPC_CHANNELS.modelsListInstalled, serverId),
    search: (request: HubSearchRequest) => ipcRenderer.invoke(IPC_CHANNELS.modelsSearch, request),
    getDetail: (repo: string, serverId?: string) => ipcRenderer.invoke(IPC_CHANNELS.modelsGetDetail, repo, serverId),
    listCurated: (serverId?: string) => ipcRenderer.invoke(IPC_CHANNELS.modelsListCurated, serverId),
    getCuratedPull: (entryId: string, buildId: string, serverId?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.modelsGetCuratedPull, entryId, buildId, serverId),
    checkCurated: (entryId: string, buildId: string, serverId?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.modelsCheckCurated, entryId, buildId, serverId),
    checkCuratedList: () => ipcRenderer.invoke(IPC_CHANNELS.modelsCheckCuratedList),
    getCuratedSettings: () => ipcRenderer.invoke(IPC_CHANNELS.modelsCuratedSettings),
    setCuratedEnabled: (enabled: boolean) => ipcRenderer.invoke(IPC_CHANNELS.modelsCuratedSetEnabled, enabled),
    onCuratedChanged: listener => {
      const handler = () => listener();
      ipcRenderer.on(IPC_CHANNELS.modelsCuratedChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.modelsCuratedChanged, handler);
    },
    listPulls: () => ipcRenderer.invoke(IPC_CHANNELS.modelsListPulls),
    pull: (request: ModelPullRequest) => ipcRenderer.invoke(IPC_CHANNELS.modelsPull, request),
    cancelPull: (key: string) => ipcRenderer.invoke(IPC_CHANNELS.modelsCancelPull, key),
    resumePull: (key: string) => ipcRenderer.invoke(IPC_CHANNELS.modelsResumePull, key),
    dismissPull: (key: string) => ipcRenderer.invoke(IPC_CHANNELS.modelsDismissPull, key),
    remove: (name: string, serverId?: string) => ipcRenderer.invoke(IPC_CHANNELS.modelsRemove, name, serverId),
    getStoreLocation: (serverId?: string) => ipcRenderer.invoke(IPC_CHANNELS.modelsGetStoreLocation, serverId),
    getLoadedState: (modelId: string) => ipcRenderer.invoke(IPC_CHANNELS.modelsGetLoadedState, modelId),
    getHfToken: () => ipcRenderer.invoke(IPC_CHANNELS.modelsGetHfAccess),
    setHfToken: (token: string) => ipcRenderer.invoke(IPC_CHANNELS.modelsSaveHfAccess, token),
    clearHfToken: () => ipcRenderer.invoke(IPC_CHANNELS.modelsClearHfAccess),
    onHfTokenChanged: listener => {
      const handler = (_event: unknown, status: HfTokenStatus) => listener(status);
      ipcRenderer.on(IPC_CHANNELS.modelsHfAccessChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.modelsHfAccessChanged, handler);
    },
    onPullsChanged: listener => {
      const handler = (_event: unknown, pulls: ModelPull[]) => listener(pulls);
      ipcRenderer.on(IPC_CHANNELS.modelsPullsChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.modelsPullsChanged, handler);
    },
    onInstalledChanged: listener => {
      const handler = (_event: unknown, serverId: string) => listener(serverId);
      ipcRenderer.on(IPC_CHANNELS.modelsInstalledChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.modelsInstalledChanged, handler);
    },
  },
  installedApps: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.installedAppsList),
    refresh: () => ipcRenderer.invoke(IPC_CHANNELS.installedAppsRefresh),
    available: (artifactId?: string) => ipcRenderer.invoke(IPC_CHANNELS.installedAppsAvailable, artifactId),
    install: (request: InstalledAppInstallRequest) => ipcRenderer.invoke(IPC_CHANNELS.installedAppsInstall, request),
    open: (appId: string) => ipcRenderer.invoke(IPC_CHANNELS.installedAppsOpen, appId),
    uninstall: (appId: string) => ipcRenderer.invoke(IPC_CHANNELS.installedAppsUninstall, appId),
    onChanged: listener => {
      const handler = (_event: unknown, snapshot: InstalledAppsSnapshot) => listener(snapshot);
      ipcRenderer.on(IPC_CHANNELS.installedAppsChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.installedAppsChanged, handler);
    },
  },
  auth: {
    getState: () => ipcRenderer.invoke(IPC_CHANNELS.authGetState),
    signIn: () => ipcRenderer.invoke(IPC_CHANNELS.authSignIn),
    cancelSignIn: () => ipcRenderer.invoke(IPC_CHANNELS.authCancelSignIn),
    signOut: () => ipcRenderer.invoke(IPC_CHANNELS.authSignOut),
    setEnvironment: (selection: EnvironmentSelection) => ipcRenderer.invoke(IPC_CHANNELS.authSetEnvironment, selection),
    retryIdentity: () => ipcRenderer.invoke(IPC_CHANNELS.authRetryIdentity),
    openAccountPage: (page: AccountPage) => ipcRenderer.invoke(IPC_CHANNELS.authOpenAccountPage, page),
    onStateChanged: listener => {
      // The raw IpcRendererEvent carries a `sender` handle; forwarding only the payload keeps
      // renderer code from reaching back into main through it.
      const handler = (_event: unknown, state: AuthState) => listener(state);
      ipcRenderer.on(IPC_CHANNELS.authStateChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.authStateChanged, handler);
    },
  },
  account: {
    getCredits: () => ipcRenderer.invoke(IPC_CHANNELS.accountGetCredits),
    getProfile: () => ipcRenderer.invoke(IPC_CHANNELS.accountGetProfile),
    getBilling: () => ipcRenderer.invoke(IPC_CHANNELS.accountGetBilling),
    subscribePlan: priceId => ipcRenderer.invoke(IPC_CHANNELS.accountSubscribePlan, priceId),
    purchaseCredits: (packageId, acceptedTerms) =>
      ipcRenderer.invoke(IPC_CHANNELS.accountPurchaseCredits, packageId, acceptedTerms),
    sendFeedback: submission => ipcRenderer.invoke(IPC_CHANNELS.accountSendFeedback, submission),
    getSelection: (fresh?: boolean) => ipcRenderer.invoke(IPC_CHANNELS.accountGetSelection, fresh ?? false),
    selectPayer: (organizationId: string | null) => ipcRenderer.invoke(IPC_CHANNELS.accountSelectPayer, organizationId),
    onSelectionChanged: listener => {
      const handler = (_event: unknown, selection: AccountSelection) => listener(selection);
      ipcRenderer.on(IPC_CHANNELS.accountSelectionChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.accountSelectionChanged, handler);
    },
  },
  usage: {
    getHistory: (window: UsageWindowId, force?: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.usageGetHistory, window, force ?? false),
    getLocal: (window: UsageWindowId, force?: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.usageGetLocal, window, force ?? false),
  },
  appearance: {
    recordAmbientGlowChoice: (choice: AmbientGlowChoice) =>
      ipcRenderer.invoke(IPC_CHANNELS.appearanceRecordAmbientGlowChoice, choice),
  },
  fleet: {
    getState: () => ipcRenderer.invoke(IPC_CHANNELS.fleetGetState),
    refresh: () => ipcRenderer.invoke(IPC_CHANNELS.fleetRefresh),
    setConsent: (consent: boolean) => ipcRenderer.invoke(IPC_CHANNELS.fleetSetConsent, consent),
    sendNow: () => ipcRenderer.invoke(IPC_CHANNELS.fleetSendNow),
    onStateChanged: listener => {
      const handler = (_event: unknown, state: FleetState) => listener(state);
      ipcRenderer.on(IPC_CHANNELS.fleetStateChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.fleetStateChanged, handler);
    },
  },
  chat: {
    onModelsChanged: listener => {
      const handler = () => listener();
      ipcRenderer.on(IPC_CHANNELS.chatModelsChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.chatModelsChanged, handler);
    },
    listSuggestionModels: () => ipcRenderer.invoke(IPC_CHANNELS.chatListSuggestionModels),
    getLocalContext: () => ipcRenderer.invoke(IPC_CHANNELS.chatGetLocalContext),
    setLocalContext: setting => ipcRenderer.invoke(IPC_CHANNELS.chatSetLocalContext, setting),
    getLocalContextFit: () => ipcRenderer.invoke(IPC_CHANNELS.chatGetLocalContextFit),
    onLocalContextChanged: listener => {
      const handler = (_event: unknown, setting: LocalContextSetting) => listener(setting);
      ipcRenderer.on(IPC_CHANNELS.chatLocalContextChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.chatLocalContextChanged, handler);
    },
    getLocalImageEndpoint: () => ipcRenderer.invoke(IPC_CHANNELS.chatGetLocalImageEndpoint),
    setLocalImageEndpoint: (endpoint: string) => ipcRenderer.invoke(IPC_CHANNELS.chatSetLocalImageEndpoint, endpoint),
    getSpawnLocation: () => ipcRenderer.invoke(IPC_CHANNELS.chatGetSpawnLocation),
    setSpawnLocation: (location: SpawnLocation) => ipcRenderer.invoke(IPC_CHANNELS.chatSetSpawnLocation, location),
    onSpawnLocation: listener => {
      const handler = (_event: unknown, location: SpawnLocation) => listener(location);
      ipcRenderer.on(IPC_CHANNELS.chatSpawnLocation, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.chatSpawnLocation, handler);
    },
    listCreationTools: (model: string) => ipcRenderer.invoke(IPC_CHANNELS.chatListCreationTools, model),
    settleLocalModel: (sessionId: string) => ipcRenderer.invoke(IPC_CHANNELS.chatSettleLocalModel, sessionId),
    getTurnExtensions: () => ipcRenderer.invoke(IPC_CHANNELS.chatGetTurnExtensions),
    setTurnExtensions: (extensions: number) => ipcRenderer.invoke(IPC_CHANNELS.chatSetTurnExtensions, extensions),
    getShellSandbox: () => ipcRenderer.invoke(IPC_CHANNELS.chatGetShellSandbox),
    setShellSandbox: (enabled: boolean | null) => ipcRenderer.invoke(IPC_CHANNELS.chatSetShellSandbox, enabled),
    getSandboxNetwork: () => ipcRenderer.invoke(IPC_CHANNELS.chatGetSandboxNetwork),
    setSandboxNetwork: (enabled: boolean | null) => ipcRenderer.invoke(IPC_CHANNELS.chatSetSandboxNetwork, enabled),
    addSandboxHost: (scope: SandboxNetworkListScope, host: string, project?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatAddSandboxHost, scope, host, project),
    removeSandboxHost: (scope: SandboxNetworkListScope, host: string, project?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatRemoveSandboxHost, scope, host, project),
    allowRefusedHost: (sessionId: string, callId: string, host: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatAllowRefusedHost, sessionId, callId, host),
    getModelSettings: (modelId: string) => ipcRenderer.invoke(IPC_CHANNELS.chatGetModelSettings, modelId),
    getUnsupportedModelSettings: (modelId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatGetUnsupportedModelSettings, modelId),
    setModelSettings: (modelId: string, settings: ModelSettings) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatSetModelSettings, modelId, settings),
    getModelLoadOffer: (modelId: string, draftTokens?: number) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatGetModelLoadOffer, modelId, draftTokens),
    setSessionOrchestratorLabel: (sessionId: string, label: OrchestratorLabel) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatSetSessionOrchestratorLabel, sessionId, label),
    setSessionOrchestrate: (sessionId: string, orchestrate: boolean, budgetCredits?: number) =>
      budgetCredits === undefined
        ? ipcRenderer.invoke(IPC_CHANNELS.chatSetSessionOrchestrate, sessionId, orchestrate)
        : ipcRenderer.invoke(IPC_CHANNELS.chatSetSessionOrchestrate, sessionId, orchestrate, budgetCredits),
    raiseRunBudget: (sessionId: string, budgetCredits: number) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatRaiseRunBudget, sessionId, budgetCredits),
    getRolePolicy: () => ipcRenderer.invoke(IPC_CHANNELS.chatGetRolePolicy),
    setRolePolicy: (policy: RolePolicy) => ipcRenderer.invoke(IPC_CHANNELS.chatSetRolePolicy, policy),
    confirmArchive: (question: ArchiveQuestion) => ipcRenderer.invoke(IPC_CHANNELS.chatConfirmArchive, question),
    exportSession: (sessionId: string, format: ChatSessionExportFormat) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatExportSession, sessionId, format),
    exportReply: (sessionId: string, messageId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatExportReply, sessionId, messageId),
    revealExport: (path: string) => ipcRenderer.invoke(IPC_CHANNELS.chatRevealExport, path),
    sessionMarkdown: (sessionId: string) => ipcRenderer.invoke(IPC_CHANNELS.chatSessionMarkdown, sessionId),
    exportLocalData: () => ipcRenderer.invoke(IPC_CHANNELS.chatExportLocalData),
    listSessions: () => ipcRenderer.invoke(IPC_CHANNELS.chatListSessions),
    createSession: (request?: CreateSessionRequest) => ipcRenderer.invoke(IPC_CHANNELS.chatCreateSession, request),
    leaveTemporarySession: (sessionId: string) => ipcRenderer.invoke(IPC_CHANNELS.chatTemporaryLeave, sessionId),
    undoTemporaryLeave: (sessionId: string) => ipcRenderer.invoke(IPC_CHANNELS.chatTemporaryUndo, sessionId),
    commitTemporaryDeletion: (sessionId: string) => ipcRenderer.invoke(IPC_CHANNELS.chatTemporaryCommit, sessionId),
    continueAsLocalCopy: (sessionId: string, attachmentIds?: readonly string[]) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatContinueAsLocalCopy, sessionId, attachmentIds),
    updateProject: (request: UpdateProjectRequest) => ipcRenderer.invoke(IPC_CHANNELS.chatUpdateProject, request),
    pickProjectDirectory: () => ipcRenderer.invoke(IPC_CHANNELS.chatPickProjectDirectory),
    launchSignals: () => ipcRenderer.invoke(IPC_CHANNELS.chatLaunchSignals),
    workspaceChanges: (sessionId: string) => ipcRenderer.invoke(IPC_CHANNELS.chatWorkspaceChanges, sessionId),
    addContextDirectory: (sessionId: string, path?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatAddContextDirectory, sessionId, path),
    removeContextDirectory: (sessionId: string, directory: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatRemoveContextDirectory, sessionId, directory),
    inspectWorktreeRemoval: (sessionId: string, alsoDeleting?: string[]) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatInspectWorktreeRemoval, sessionId, alsoDeleting),
    listWorktrees: (directory: string) => ipcRenderer.invoke(IPC_CHANNELS.chatListWorktrees, directory),
    removeWorktrees: (directory: string, paths?: string[]) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatRemoveWorktrees, directory, paths),
    revealWorktree: (directory: string, path: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatRevealWorktree, directory, path),
    revealSessionFolder: (sessionId: string) => ipcRenderer.invoke(IPC_CHANNELS.chatRevealSessionFolder, sessionId),
    suggestNextPrompt: (sessionId: string, model?: string | null) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatSuggestNextPrompt, sessionId, model ?? null),
    getRunSpend: (rootSessionId: string) => ipcRenderer.invoke(IPC_CHANNELS.chatGetRunSpend, rootSessionId),
    getHeldRelays: (sessionId: string) => ipcRenderer.invoke(IPC_CHANNELS.chatGetHeldRelays, sessionId),
    resolveHeldRelay: (sessionId: string, heldId: string, deliver: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatResolveHeldRelay, sessionId, heldId, deliver === true),
    startSpawnSuggestion: (request: StartSpawnSuggestionRequest) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatStartSpawnSuggestion, request),
    startSideChat: (request: StartSideChatRequest) => ipcRenderer.invoke(IPC_CHANNELS.chatStartSideChat, request),
    dismissSpawnSuggestion: (sessionId: string, suggestionId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatDismissSpawnSuggestion, sessionId, suggestionId),
    pickAttachments: (hostId: string, sessionId: string, batchId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatPickAttachments, hostId, sessionId, batchId),
    addAttachments: (hostId: string, sessionId: string, inputs: ChatAttachmentInput[], batchId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatAddAttachments, hostId, sessionId, inputs, batchId),
    cancelAttachmentUpload: (batchId: string, fileIndex?: number) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatCancelAttachmentUpload, batchId, fileIndex),
    onAttachmentUploadProgress: listener => {
      const handler = (_event: unknown, progress: Parameters<typeof listener>[0]) => listener(progress);
      ipcRenderer.on(IPC_CHANNELS.chatAttachmentUploadProgress, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.chatAttachmentUploadProgress, handler);
    },
    imageAction: (image: ChatImageRef, action: ChatImageAction) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatImageAction, image, action),
    checkFilePaths: (sessionId: string, paths: string[]) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatCheckFilePaths, sessionId, paths),
    openFilePath: (sessionId: string, path: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatOpenFilePath, sessionId, path),
    readFilePath: (sessionId: string, path: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatReadFilePath, sessionId, path),
    filePathAction: (sessionId: string, path: string, action: ChatFilePathAction) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatFilePathAction, sessionId, path, action),
    listArtifacts: (query?: ChatArtifactListQuery) => ipcRenderer.invoke(IPC_CHANNELS.chatListArtifacts, query),
    artifactCounts: (query?: ChatArtifactCountsQuery) => ipcRenderer.invoke(IPC_CHANNELS.chatArtifactCounts, query),
    readArtifact: (artifactId: string) => ipcRenderer.invoke(IPC_CHANNELS.chatReadArtifact, artifactId),
    listArtifactVersions: (artifactId: string) => ipcRenderer.invoke(IPC_CHANNELS.chatListArtifactVersions, artifactId),
    readArtifactVersion: (artifactId: string, version: number) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatReadArtifactVersion, artifactId, version),
    readArtifactThumbnail: (artifactId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatReadArtifactThumbnail, artifactId),
    publishArtifact: (request: ChatArtifactPublishRequest) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatPublishArtifact, request),
    readArtifactPublishState: (artifactId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatReadArtifactPublishState, artifactId),
    renameArtifact: (artifactId: string, title: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatRenameArtifact, artifactId, title),
    setArtifactAccess: change => ipcRenderer.invoke(IPC_CHANNELS.chatSetArtifactAccess, change),
    deleteArtifact: (artifactId: string, unpublish: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatDeleteArtifact, artifactId, unpublish),
    unpublishArtifact: (artifactId: string) => ipcRenderer.invoke(IPC_CHANNELS.chatUnpublishArtifact, artifactId),
    downloadArtifact: (artifactId: string) => ipcRenderer.invoke(IPC_CHANNELS.chatDownloadArtifact, artifactId),
    onArtifactPublishProgress: listener => {
      const handler = (_event: unknown, progress: ChatArtifactPublishProgress) => listener(progress);
      ipcRenderer.on(IPC_CHANNELS.chatArtifactPublishProgress, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.chatArtifactPublishProgress, handler);
    },
    listVideoJobs: (sessionId: string) => ipcRenderer.invoke(IPC_CHANNELS.chatListVideoJobs, sessionId),
    cancelVideoJob: (sessionId: string, jobId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatCancelVideoJob, sessionId, jobId),
    recheckVideoJob: (sessionId: string, jobId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatRecheckVideoJob, sessionId, jobId),
    openVideo: (sessionId: string, jobId: string) => ipcRenderer.invoke(IPC_CHANNELS.chatOpenVideo, sessionId, jobId),
    saveVideo: (sessionId: string, jobId: string) => ipcRenderer.invoke(IPC_CHANNELS.chatSaveVideo, sessionId, jobId),
    copyVideoLink: (sessionId: string, jobId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatCopyVideoLink, sessionId, jobId),
    listSkills: scope => ipcRenderer.invoke(IPC_CHANNELS.chatListSkills, scope),
    setProjectSkillsTrusted: (scope, trusted, expectedProjectDirectory) =>
      ipcRenderer.invoke(IPC_CHANNELS.chatSetProjectSkillsTrusted, scope, trusted, expectedProjectDirectory),
  },
  skillMarket: {
    browse: (filters, page) => ipcRenderer.invoke(IPC_CHANNELS.skillMarketBrowse, filters, page),
    recommended: () => ipcRenderer.invoke(IPC_CHANNELS.skillMarketRecommended),
    listing: ref => ipcRenderer.invoke(IPC_CHANNELS.skillMarketListing, ref),
    importListing: request => ipcRenderer.invoke(IPC_CHANNELS.skillMarketImport, request),
    imports: () => ipcRenderer.invoke(IPC_CHANNELS.skillMarketImports),
    openOnWeb: target => ipcRenderer.invoke(IPC_CHANNELS.skillMarketOpenOnWeb, target),
    readLocalSkill: ref => ipcRenderer.invoke(IPC_CHANNELS.skillMarketReadLocal, ref),
    pickUploadSource: () => ipcRenderer.invoke(IPC_CHANNELS.skillMarketPickUpload),
    saveSkill: request => ipcRenderer.invoke(IPC_CHANNELS.skillMarketSave, request),
    organizations: () => ipcRenderer.invoke(IPC_CHANNELS.skillMarketOrgs),
    publish: request => ipcRenderer.invoke(IPC_CHANNELS.skillMarketPublish, request),
    submitVersion: request => ipcRenderer.invoke(IPC_CHANNELS.skillMarketSubmitVersion, request),
    mine: () => ipcRenderer.invoke(IPC_CHANNELS.skillMarketMine),
    withdraw: listingId => ipcRenderer.invoke(IPC_CHANNELS.skillMarketWithdraw, listingId),
    copyShareLink: listingId => ipcRenderer.invoke(IPC_CHANNELS.skillMarketCopyShareLink, listingId),
    openSource: url => ipcRenderer.invoke(IPC_CHANNELS.skillMarketOpenSource, url),
  },
  model: {
    getState: sessionId => ipcRenderer.invoke(IPC_CHANNELS.modelGetState, sessionId),
    openDialog: sessionId => ipcRenderer.invoke(IPC_CHANNELS.modelOpenDialog, sessionId),
    close: sessionId => ipcRenderer.invoke(IPC_CHANNELS.modelClose, sessionId),
    readAsset: sessionId => ipcRenderer.invoke(IPC_CHANNELS.modelReadAsset, sessionId),
    reportBuild: (sessionId, report) => ipcRenderer.invoke(IPC_CHANNELS.modelBuildReport, sessionId, report),
    writeGlb: (sessionId, request) => ipcRenderer.invoke(IPC_CHANNELS.modelWriteGlb, sessionId, request),
    setParam: (sessionId, request) => ipcRenderer.invoke(IPC_CHANNELS.modelSetParam, sessionId, request),
    saveExport: (sessionId, request) => ipcRenderer.invoke(IPC_CHANNELS.modelSaveExport, sessionId, request),
    setRecording: active => ipcRenderer.invoke(IPC_CHANNELS.modelSetRecording, active),
    captureResult: result => ipcRenderer.send(IPC_CHANNELS.modelCaptureResult, result),
    onState: listener => {
      const handler = (_event: unknown, update: ModelStateUpdate) => listener(update);
      ipcRenderer.on(IPC_CHANNELS.modelState, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.modelState, handler);
    },
    onCaptureRequest: listener => {
      const handler = (_event: unknown, request: ModelCaptureRequestEvent) => listener(request);
      ipcRenderer.on(IPC_CHANNELS.modelCaptureRequest, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.modelCaptureRequest, handler);
    },
    listVersions: sessionId => ipcRenderer.invoke(IPC_CHANNELS.modelListVersions, sessionId),
    wantsVersion: (sessionId, generation) => ipcRenderer.invoke(IPC_CHANNELS.modelWantsVersion, sessionId, generation),
    recordVersion: (sessionId, request) => ipcRenderer.invoke(IPC_CHANNELS.modelRecordVersion, sessionId, request),
    restoreVersion: (sessionId, number) => ipcRenderer.invoke(IPC_CHANNELS.modelRestoreVersion, sessionId, number),
    onVersions: listener => {
      const handler = (_event: unknown, update: ModelVersionsUpdate) => listener(update);
      ipcRenderer.on(IPC_CHANNELS.modelVersions, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.modelVersions, handler);
    },
  },
  simulator: {
    getState: () => ipcRenderer.invoke(IPC_CHANNELS.simulatorGetState),
    listDevices: () => ipcRenderer.invoke(IPC_CHANNELS.simulatorListDevices),
    attach: (udid: string) => ipcRenderer.invoke(IPC_CHANNELS.simulatorAttach, udid),
    detach: () => ipcRenderer.invoke(IPC_CHANNELS.simulatorDetach),
    input: (input: SimulatorPaneInput) => ipcRenderer.invoke(IPC_CHANNELS.simulatorInput, input),
    onState: listener => {
      const handler = (_event: unknown, state: SimulatorViewState) => listener(state);
      ipcRenderer.on(IPC_CHANNELS.simulatorState, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.simulatorState, handler);
    },
    onFrame: listener => {
      const handler = (_event: unknown, frame: SimulatorFrame) => listener(frame);
      ipcRenderer.on(IPC_CHANNELS.simulatorFrame, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.simulatorFrame, handler);
    },
  },
  artifacts: {
    compile: request => ipcRenderer.invoke(IPC_CHANNELS.artifactsCompile, request),
  },
  browser: {
    setPane: (request: BrowserPaneRequest) => ipcRenderer.invoke(IPC_CHANNELS.browserSetPane, request),
    freezeFrame: (request: BrowserFreezeFrameRequest) => ipcRenderer.invoke(IPC_CHANNELS.browserFreezeFrame, request),
    navigate: (request: BrowserNavigateRequest) => ipcRenderer.invoke(IPC_CHANNELS.browserNavigate, request),
    openArtifact: (request: BrowserOpenArtifactRequest) =>
      ipcRenderer.invoke(IPC_CHANNELS.browserOpenArtifact, request),
    go: (request: BrowserGoRequest) => ipcRenderer.invoke(IPC_CHANNELS.browserGo, request),
    tab: (request: BrowserTabRequest) => ipcRenderer.invoke(IPC_CHANNELS.browserTab, request),
    onPageState: listener => {
      const handler = (_event: unknown, event: BrowserPageStateEvent) => listener(event);
      ipcRenderer.on(IPC_CHANNELS.browserPageState, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.browserPageState, handler);
    },
    cookies: {
      getState: sessionId => ipcRenderer.invoke(IPC_CHANNELS.browserCookiesGetState, sessionId),
      setRetention: retention => ipcRenderer.invoke(IPC_CHANNELS.browserCookiesSetRetention, retention),
      listProfiles: sessionId => ipcRenderer.invoke(IPC_CHANNELS.browserCookiesListProfiles, sessionId),
      listHosts: (sessionId, profileDir) =>
        ipcRenderer.invoke(IPC_CHANNELS.browserCookiesListHosts, sessionId, profileDir),
      import: (profile, request) => ipcRenderer.invoke(IPC_CHANNELS.browserCookiesImport, profile, request),
      forget: (profile, host) => ipcRenderer.invoke(IPC_CHANNELS.browserCookiesForget, profile, host),
      clear: profile => ipcRenderer.invoke(IPC_CHANNELS.browserCookiesClear, profile),
      onChanged: listener => {
        const handler = () => listener();
        ipcRenderer.on(IPC_CHANNELS.browserCookiesChanged, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.browserCookiesChanged, handler);
      },
    },
  },
  files: {
    // Electron removed File.path in v32; webUtils is the replacement and it only works on this
    // side of the bridge, so a dropped file's path is resolved here and the bytes never have to
    // cross IPC. Returns '' for anything with no path of its own (a drag out of a web page).
    pathFor: (file: File) => {
      try {
        return webUtils.getPathForFile(file);
      } catch {
        return '';
      }
    },
  },
  sidebar: {
    getSections: () => ipcRenderer.invoke(IPC_CHANNELS.sidebarGetSections),
    createSection: (name: string, sessionId?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.sidebarCreateSection, name, sessionId),
    renameSection: (sectionId: string, name: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.sidebarRenameSection, sectionId, name),
    deleteSection: (sectionId: string) => ipcRenderer.invoke(IPC_CHANNELS.sidebarDeleteSection, sectionId),
    moveSession: (sessionId: string, sectionId: string | null) =>
      ipcRenderer.invoke(IPC_CHANNELS.sidebarMoveSession, sessionId, sectionId),
  },
  composerDrafts: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.composerDraftsList),
    save: (sessionId: string, text: string) => ipcRenderer.invoke(IPC_CHANNELS.composerDraftsSave, sessionId, text),
  },
  mcp: {
    getServers: () => ipcRenderer.invoke(IPC_CHANNELS.mcpGetServers),
    addServer: (input: McpServerInput) => ipcRenderer.invoke(IPC_CHANNELS.mcpAddServer, input),
    updateServer: (id: string, input: McpServerInput) => ipcRenderer.invoke(IPC_CHANNELS.mcpUpdateServer, id, input),
    removeServer: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.mcpRemoveServer, id),
    setServerEnabled: (id: string, enabled: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.mcpSetServerEnabled, id, enabled),
    reconnectServer: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.mcpReconnectServer, id),
    onChanged: listener => {
      const handler = (_event: unknown, state: McpServersState) => listener(state);
      ipcRenderer.on(IPC_CHANNELS.mcpServersChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.mcpServersChanged, handler);
    },
  },
  modelServers: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.modelServersList),
    probe: (input: ModelServerProbeInput) => ipcRenderer.invoke(IPC_CHANNELS.modelServersProbe, input),
    add: (input: ModelServerAddInput) => ipcRenderer.invoke(IPC_CHANNELS.modelServersAdd, input),
    update: (id: string, input: ModelServerUpdateInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.modelServersUpdate, id, input),
    remove: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.modelServersRemove, id),
    check: (id?: string) => ipcRenderer.invoke(IPC_CHANNELS.modelServersCheck, id),
    probedHardware: () => ipcRenderer.invoke(IPC_CHANNELS.modelServersProbedHardware),
    launch: (id: string, action: ModelServerLaunchAction) =>
      ipcRenderer.invoke(IPC_CHANNELS.modelServersLaunch, id, action),
    onChanged: listener => {
      const handler = (_event: unknown, servers: ModelServerView[]) => listener(servers);
      ipcRenderer.on(IPC_CHANNELS.modelServersChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.modelServersChanged, handler);
    },
  },
  tools: {
    getAccess: () => ipcRenderer.invoke(IPC_CHANNELS.toolsGetAccess),
    grantAccess: () => ipcRenderer.invoke(IPC_CHANNELS.toolsGrantAccess),
    revokeAccess: (root: string) => ipcRenderer.invoke(IPC_CHANNELS.toolsRevokeAccess, root),
  },
  permissions: {
    getState: () => ipcRenderer.invoke(IPC_CHANNELS.permissionsGetState),
    setRules: (scope, lists) => ipcRenderer.invoke(IPC_CHANNELS.permissionsSetRules, scope, lists),
    setSharing: (share: boolean) => ipcRenderer.invoke(IPC_CHANNELS.permissionsSetSharing, share),
    forgetLaunch: launch => ipcRenderer.invoke(IPC_CHANNELS.permissionsForgetLaunch, launch),
    exportApprovalSummary: () => ipcRenderer.invoke(IPC_CHANNELS.permissionsExportApprovalSummary),
    previewApprovalLogExport: options => ipcRenderer.invoke(IPC_CHANNELS.permissionsApprovalLogExportPreview, options),
    saveApprovalLogExport: options => ipcRenderer.invoke(IPC_CHANNELS.permissionsApprovalLogExportSave, options),
  },
  capabilities: {
    getState: () => ipcRenderer.invoke(IPC_CHANNELS.capabilitiesGetState),
    revoke: (grantId: string) => ipcRenderer.invoke(IPC_CHANNELS.capabilitiesRevoke, grantId),
  },
  claudeImport: {
    getState: () => ipcRenderer.invoke(IPC_CHANNELS.claudeImportGetState),
    setCodeSettings: patch => ipcRenderer.invoke(IPC_CHANNELS.claudeImportSetCodeSettings, patch),
    pickCodeFolder: (reset: boolean) => ipcRenderer.invoke(IPC_CHANNELS.claudeImportPickCodeFolder, reset),
    syncCode: () => ipcRenderer.invoke(IPC_CHANNELS.claudeImportSyncCode),
    importChatExport: () => ipcRenderer.invoke(IPC_CHANNELS.claudeImportChatExport),
    setWatchFolder: (clear: boolean) => ipcRenderer.invoke(IPC_CHANNELS.claudeImportSetWatchFolder, clear),
    setWebSettings: patch => ipcRenderer.invoke(IPC_CHANNELS.claudeImportSetWebSettings, patch),
    syncWeb: () => ipcRenderer.invoke(IPC_CHANNELS.claudeImportSyncWeb),
    dismissHint: id => ipcRenderer.invoke(IPC_CHANNELS.claudeImportDismissHint, id),
    remove: kind => ipcRenderer.invoke(IPC_CHANNELS.claudeImportRemove, kind),
    onStateChanged: listener => {
      const handler = (_event: unknown, state: ClaudeImportState) => listener(state);
      ipcRenderer.on(IPC_CHANNELS.claudeImportStateChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.claudeImportStateChanged, handler);
    },
    onSessionsChanged: listener => {
      const handler = () => listener();
      ipcRenderer.on(IPC_CHANNELS.claudeImportedSessionsChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.claudeImportedSessionsChanged, handler);
    },
    watchWebChat: (sessionId: string | null) => ipcRenderer.invoke(IPC_CHANNELS.claudeImportWatchWebChat, sessionId),
    resolveWebParts: (sessionId: string, messageId: string, retry?: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.claudeImportResolveWebParts, sessionId, messageId, retry === true),
    openWebPart: (sessionId: string, messageId: string, ref: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.claudeImportOpenWebPart, sessionId, messageId, ref),
    onSessionUpdated: listener => {
      const handler = (_event: unknown, sessionId: string) => listener(sessionId);
      ipcRenderer.on(IPC_CHANNELS.claudeImportedSessionUpdated, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.claudeImportedSessionUpdated, handler);
    },
  },
  pullRequests: {
    watch: (sessionId: string | null) => ipcRenderer.invoke(IPC_CHANNELS.prWatch, sessionId),
    getState: (sessionId: string) => ipcRenderer.invoke(IPC_CHANNELS.prGetState, sessionId),
    bind: (sessionId: string, url: string) => ipcRenderer.invoke(IPC_CHANNELS.prBind, sessionId, url),
    dismiss: (sessionId: string) => ipcRenderer.invoke(IPC_CHANNELS.prDismiss, sessionId),
    refresh: (sessionId: string) => ipcRenderer.invoke(IPC_CHANNELS.prRefresh, sessionId),
    setOption: (sessionId: string, option: PrOption, enabled: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.prSetOption, sessionId, option, enabled),
    getAutoFixAttempts: () => ipcRenderer.invoke(IPC_CHANNELS.prGetAutoFixAttempts),
    setAutoFixAttempts: (attempts: number) => ipcRenderer.invoke(IPC_CHANNELS.prSetAutoFixAttempts, attempts),
    getAutomationDefaults: () => ipcRenderer.invoke(IPC_CHANNELS.prGetAutomationDefaults),
    setAutomationDefault: (option: PrDefaultKey, enabled: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.prSetAutomationDefault, option, enabled),
    onStateChanged: listener => {
      const handler = (_event: unknown, state: PrBarState) => listener(state);
      ipcRenderer.on(IPC_CHANNELS.prStateChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.prStateChanged, handler);
    },
    getSummaries: () => ipcRenderer.invoke(IPC_CHANNELS.prGetSummaries),
    onSummaryChanged: listener => {
      const handler = (_event: unknown, summary: PrSummaryEvent) => listener(summary);
      ipcRenderer.on(IPC_CHANNELS.prSummaryChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.prSummaryChanged, handler);
    },
    getReviews: () => ipcRenderer.invoke(IPC_CHANNELS.prGetReviews),
    onReviewChanged: listener => {
      const handler = (_event: unknown, event: ReviewRecordEvent) => listener(event);
      ipcRenderer.on(IPC_CHANNELS.prReviewChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.prReviewChanged, handler);
    },
  },
  terminal: {
    list: (sessionId: string) => ipcRenderer.invoke(IPC_CHANNELS.terminalList, sessionId),
    create: (request: TerminalCreateRequest) => ipcRenderer.invoke(IPC_CHANNELS.terminalCreate, request),
    attach: (terminalId: string) => ipcRenderer.invoke(IPC_CHANNELS.terminalAttach, terminalId),
    detach: (terminalId: string) => ipcRenderer.send(IPC_CHANNELS.terminalDetach, terminalId),
    write: (terminalId: string, data: string) => ipcRenderer.send(IPC_CHANNELS.terminalInput, terminalId, data),
    resize: (terminalId: string, cols: number, rows: number) =>
      ipcRenderer.send(IPC_CHANNELS.terminalResize, terminalId, cols, rows),
    restart: (terminalId: string) => ipcRenderer.invoke(IPC_CHANNELS.terminalRestart, terminalId),
    close: (terminalId: string) => ipcRenderer.invoke(IPC_CHANNELS.terminalClose, terminalId),
    onData: listener => {
      const handler = (_event: unknown, event: TerminalDataEvent) => listener(event);
      ipcRenderer.on(IPC_CHANNELS.terminalData, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.terminalData, handler);
    },
    onChanged: listener => {
      const handler = (_event: unknown, event: TerminalsChangedEvent) => listener(event);
      ipcRenderer.on(IPC_CHANNELS.terminalsChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.terminalsChanged, handler);
    },
  },
  shell: {
    openExternal: (url: string) => ipcRenderer.invoke(IPC_CHANNELS.shellOpenExternal, url),
  },
  webProjects: {
    getState: () => ipcRenderer.invoke(IPC_CHANNELS.webProjectsGetState),
    refresh: () => ipcRenderer.invoke(IPC_CHANNELS.webProjectsRefresh),
    create: request => ipcRenderer.invoke(IPC_CHANNELS.webProjectsCreate, request),
    add: request => ipcRenderer.invoke(IPC_CHANNELS.webProjectsAdd, request),
    remove: request => ipcRenderer.invoke(IPC_CHANNELS.webProjectsRemove, request),
    openOnWeb: projectId => ipcRenderer.invoke(IPC_CHANNELS.webProjectsOpenOnWeb, projectId),
    onStateChanged: listener => {
      const handler = (_event: unknown, state: WebProjectsState) => listener(state);
      ipcRenderer.on(IPC_CHANNELS.webProjectsChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.webProjectsChanged, handler);
    },
  },
  chatShare: {
    getInfo: sessionId => ipcRenderer.invoke(IPC_CHANNELS.chatShareGetInfo, sessionId),
    createLink: sessionId => ipcRenderer.invoke(IPC_CHANNELS.chatShareCreateLink, sessionId),
    invite: request => ipcRenderer.invoke(IPC_CHANNELS.chatShareInvite, request),
    turnOffLinks: sessionId => ipcRenderer.invoke(IPC_CHANNELS.chatShareTurnOffLinks, sessionId),
    openOnWeb: sessionId => ipcRenderer.invoke(IPC_CHANNELS.chatShareOpenOnWeb, sessionId),
  },
  attention: {
    openServerSessions: () => ipcRenderer.invoke(IPC_CHANNELS.handoffOpenServerSessions),
    notify: (notice: AttentionNotice) => ipcRenderer.invoke(IPC_CHANNELS.attentionNotify, notice),
    claim: (sessionIds: string[]) => ipcRenderer.invoke(IPC_CHANNELS.attentionClaim, sessionIds),
    setBadgeCount: (count: number) => ipcRenderer.invoke(IPC_CHANNELS.attentionSetBadge, count),
    onOpen: listener => {
      const handler = (_event: unknown, event: AttentionOpenEvent) => listener(event);
      ipcRenderer.on(IPC_CHANNELS.attentionOpen, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.attentionOpen, handler);
    },
    takePendingOpen: () => ipcRenderer.invoke(IPC_CHANNELS.attentionTakePendingOpen),
    getNotifyScope: () => ipcRenderer.invoke(IPC_CHANNELS.attentionGetNotifyScope),
    setNotifyScope: (scope: NotifyScope) => ipcRenderer.invoke(IPC_CHANNELS.attentionSetNotifyScope, scope),
    onNotifyScope: listener => {
      const handler = (_event: unknown, scope: NotifyScope) => listener(scope);
      ipcRenderer.on(IPC_CHANNELS.attentionNotifyScope, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.attentionNotifyScope, handler);
    },
  },
  watch: {
    getPreferences: () => ipcRenderer.invoke(IPC_CHANNELS.watchGetPreferences),
    setPreferences: (patch: WatchPreferencesPatch) => ipcRenderer.invoke(IPC_CHANNELS.watchSetPreferences, patch),
    onPreferences: listener => {
      const handler = (_event: unknown, preferences: WatchPreferences) => listener(preferences);
      ipcRenderer.on(IPC_CHANNELS.watchPreferences, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.watchPreferences, handler);
    },
  },
  orchestrateMini: {
    publish: (payload: OrchestrateMiniPayload | null) =>
      ipcRenderer.invoke(IPC_CHANNELS.orchestrateMiniPublish, payload),
    toggle: () => ipcRenderer.invoke(IPC_CHANNELS.orchestrateMiniToggle),
    isOpen: () => ipcRenderer.invoke(IPC_CHANNELS.orchestrateMiniGetOpen),
    onOpenChanged: listener => {
      const handler = (_event: unknown, open: boolean) => listener(open);
      ipcRenderer.on(IPC_CHANNELS.orchestrateMiniOpen, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.orchestrateMiniOpen, handler);
    },
  },
  diagnostics: {
    collect: request => ipcRenderer.invoke(IPC_CHANNELS.diagnosticsCollect, request),
    reportShown: error => ipcRenderer.send(IPC_CHANNELS.diagnosticsReportShown, error),
  },
  devLog: {
    getSnapshot: () => ipcRenderer.invoke(IPC_CHANNELS.devLogGetSnapshot),
    clear: () => ipcRenderer.invoke(IPC_CHANNELS.devLogClear),
    copy: (text: string) => ipcRenderer.invoke(IPC_CHANNELS.devLogCopy, text),
    reportError: report => ipcRenderer.send(IPC_CHANNELS.devLogReportError, report),
    onRecords: listener => {
      const handler = (_event: unknown, records: DevLogRecord[]) => listener(records);
      ipcRenderer.on(IPC_CHANNELS.devLogRecords, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.devLogRecords, handler);
    },
  },
};

// Key must stay in sync with the Window declaration in src/preload/index.d.ts.
contextBridge.exposeInMainWorld('b4m', api);
