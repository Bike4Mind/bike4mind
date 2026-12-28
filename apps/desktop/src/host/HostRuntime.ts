import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import type { ActiveContextNotice } from '@shared/chat';
import { join } from 'node:path';
import { ChatModels } from '@bike4mind/common';
import type {
  BackgroundProcessInfo,
  ChatApprovalAnswer,
  ChatMoveToBackgroundResult,
  ChatSessionMode,
  CreateCodeSessionRequest,
  CreateCodeSessionResult,
  EventCursor,
  RecentFolder,
  SendMessageRequest,
} from '@shared/chat';
import type { PendingTaskDecision, TaskDecisionAnswer } from '@shared/orchestration';
import type { OpenTurn, SessionSettingsPatch } from '@shared/hostProtocol';
import type { UserTaskAction } from '@shared/orchestration';
import type { AttachmentStore } from '../main/chat/AttachmentStore';
import { attachFilePath } from '../main/chat/filePathLinks';
import { attachStoredImage } from '../main/chat/imageMenuIpc';
import { ApprovalModePreference } from '../main/chat/ApprovalModePreference';
import { ChatService, type ChatServiceDeps, type ChatServiceLogger } from '../main/chat/ChatService';
import { createCompletionRunMinter } from '../main/chat/completionRuns';
import { DeferredToolsSetting, parseDeferredToolsOverride } from '../main/chat/DeferredToolsSetting';
import { SlackConnectionStatus } from '../main/chat/SlackConnectionStatus';
import type { MessageSearchControl, MessageSearchPatch } from '../main/chat/MessageIndexer';
import { MessageQueue } from '../main/chat/MessageQueue';
import { ModelPreference } from '../main/chat/ModelPreference';
import { ApprovalLog } from '../main/chat/permissions/ApprovalLog';
import { DependencyInstaller } from '../main/chat/project/dependencyInstall';
import { inspectProject } from '../main/chat/project/inspectProject';
import { parseSkillsScope, skillsTrustTargetSchema } from '../main/chat/skills/scope';
import { RecentFolderStore } from '../main/chat/project/RecentFolderStore';
import { folderToRemember } from '../main/chat/project/recentFolderToRecord';
import { PromptCacheTtlPreference } from '../main/chat/PromptCacheTtlPreference';
import { parseReasoningEffortSetting } from '../main/chat/reasoningEffort';
import { rendererNotes } from '../main/chat/rendererNotes';
import { archiveFromSidebar, type ArchiveDecision, type SessionArchiveResult } from '../main/chat/sessionArchive';
import { SessionActivity } from '../main/chat/SessionActivity';
import { BackgroundJobsFeed } from '../main/chat/backgroundJobsFeed';
import { BACKGROUND_EXIT_HOLD_MS } from '../main/chat/backgroundWake';
import { sessionScopeFor, sessionScopeForChat, sessionScopeKey } from '../main/chat/sessionScope';
import { SessionEventLog } from '../main/chat/SessionEventLog';
import { SessionStore } from '../main/chat/SessionStore';
import { TurnExtensionsPreference } from '../main/chat/TurnExtensionsPreference';
import { ShellSandboxPreference } from '../main/chat/ShellSandboxPreference';
import { SANDBOX_NETWORK_FILE, SandboxNetworkStore } from '../main/chat/SandboxNetworkStore';
import { platformProxyBridge, SandboxNetworkGateway } from '../main/chat/tools/sandboxNetwork';
import { AccessStore } from '../main/chat/tools/AccessStore';
import { ApprovalGate } from '../main/chat/tools/ApprovalGate';
import { BackgroundProcessRegistry } from '../main/chat/tools/BackgroundProcessRegistry';
import { ForegroundCommandRegistry } from '../main/chat/tools/ForegroundCommandRegistry';
import { keepSessionWritesIn } from '../main/chat/tools/sessionScripts';
import { LocalUsageService } from '../main/usage/LocalUsageService';
import { browseDirectory, type BrowseDirectoryResult } from './fs/browseDirectory';
import { createDirectory, type CreateDirectoryResult } from './fs/createDirectory';
import { startupSweep } from './recovery/startupSweep';
import { AttachmentUploads } from './attachments/AttachmentUploads';
import {
  PDF_SIGNATURE,
  startsWithPdfSignature,
  storedAttachmentContent,
  type StoredAttachmentContent,
} from './attachments/storedAttachmentContent';
import type { SessionPageRequest } from '@shared/sessionPage';
import { NO_SKILLS, type SkillsScope, type SkillsState } from '@shared/skills';
import type {
  HostAuth,
  HostCollaborators,
  HostEnvironment,
  HostEventSink,
  HostHooks,
  HostMachineTools,
  HostProtection,
} from './ports';

/** Diagnosis only. */
const TURN_TIMING = process.env.B4M_DESKTOP_TURN_TIMING === '1';

/**
 * The model a new conversation prefers until the user has picked one (see ModelPreference),
 * and when the deployment does not offer the one they picked.
 *
 * A PREFERENCE, not a list: the real set comes from the server (see ModelCatalog), and a
 * deployment that does not offer this one gets the first model it does offer instead. It is
 * also the fixed fallback for a session file with no model saved on it - deliberately not the
 * remembered pick, so an old conversation never changes model because of a choice made in
 * another one.
 */
const PREFERRED_MODEL: string = ChatModels.CLAUDE_5_OPUS;

/**
 * The reasoning effort a conversation starts on, read per launch so a benchmark can compare
 * efforts without a rebuild. The user's own choice is per session and outranks this - see
 * SessionStore - so this only reaches a conversation that has never been given one.
 */
const REASONING_EFFORT = parseReasoningEffortSetting(process.env.B4M_DESKTOP_REASONING_EFFORT);

/** Local overrides of the server's deferred tool loading setting; see parseDeferredToolsOverride. */
const DEFERRED_TOOLS_OVERRIDE = parseDeferredToolsOverride(
  process.env.B4M_DESKTOP_DEFERRED_TOOLS,
  process.env.B4M_DESKTOP_DEFERRED_START_MAX_TOKENS
);

export type HostRuntimeOptions = {
  environment: HostEnvironment;
  events: HostEventSink;
  auth: HostAuth;
  logger: ChatServiceLogger;
  protection: HostProtection;
  machine?: HostMachineTools;
  collaborators?: HostCollaborators;
  hooks?: HostHooks;
};

/** How much of a background process's output one read returns when the client names no cursor. */
const BACKGROUND_READ_CHARS = 20_000;

export type StopBackgroundResult = { ok: true; process: BackgroundProcessInfo } | { ok: false; reason: 'notFound' };

/**
 * The agent runtime of one machine: the session store, the chat service and the collaborators
 * that build it, with no dependency on Electron. Desktop drives it in-process through IPC; a
 * headless host will drive the same object over its protocol. The methods below are the core
 * session operations that protocol serves, each a thin delegation to the service.
 */
export class HostRuntime {
  readonly store: SessionStore;
  readonly access: AccessStore;
  readonly turnExtensions: TurnExtensionsPreference;
  readonly shellSandbox: ShellSandboxPreference;
  /** The sandbox network host allowlist; steps that route commands through the proxy read it from here. */
  readonly sandboxNetwork: SandboxNetworkStore;
  readonly approvals: ApprovalGate;
  readonly approvalLog: ApprovalLog;
  readonly activity: SessionActivity;
  readonly queue: MessageQueue;
  readonly background: BackgroundProcessRegistry;
  readonly foreground: ForegroundCommandRegistry;
  readonly service: ChatService;
  /** One sequence per session across the service and the emitters that bypass it. */
  readonly eventLog = new SessionEventLog();
  /** Tasks the startup sweep blocked before ChatService existed to tell their parents; see agentsRecovered. */
  private recoveredAgents: string[] = [];
  /** The folders Code sessions were recently grounded in; also the allow-list for repository operations. */
  readonly recentFolders: RecentFolderStore;
  private readonly pullRequests: HostCollaborators['pullRequests'];
  private readonly spareWorktrees: HostCollaborators['spareWorktrees'];
  private readonly homeDirectory: string;
  private readonly logger: ChatServiceLogger;
  private readonly protection: HostProtection;
  private readonly media: HostCollaborators['media'];
  private readonly history: HostCollaborators['history'];
  private readonly messageSearch: HostCollaborators['messageSearch'];
  /** Null when the app gave no attachment store; the attachment methods are then unavailable. */
  readonly attachments: AttachmentStore | null;
  /** Uploads into `attachments`; null with it. */
  readonly uploads: AttachmentUploads | null;
  /** Self-hosted model usage from the stored conversations; one scan per scope serves every client. */
  readonly localUsage: LocalUsageService;
  /** Whether turns are offered the Slack tools; the composer refreshes it when the account changes. */
  readonly slackConnection: SlackConnectionStatus;

  constructor(options: HostRuntimeOptions) {
    const { environment, events, auth, logger, protection, machine = {}, collaborators = {}, hooks = {} } = options;
    const { pullRequests, modelServerNames, messageSearch, ...passedThrough } = collaborators;
    const dataDirectory = environment.dataDirectory;
    this.pullRequests = pullRequests;
    this.spareWorktrees = passedThrough.spareWorktrees;
    this.homeDirectory = environment.homeDirectory;
    this.logger = logger;
    this.protection = protection;
    this.media = passedThrough.media;
    this.history = passedThrough.history;
    this.messageSearch = messageSearch;
    this.attachments = passedThrough.attachments ?? null;
    this.uploads = this.attachments && new AttachmentUploads(this.attachments, { logger });
    this.recentFolders = new RecentFolderStore(join(dataDirectory, 'recent-folders.json'));

    // App-wide like approval-mode.json: a record of decisions, kept after their conversations.
    this.approvalLog = new ApprovalLog(
      join(dataDirectory, 'approval-log.jsonl'),
      message => logger.warn(message),
      undefined,
      environment.appVersion
    );
    // Beside approval-mode.json and app-wide like it; see ModelPreference for why.
    const modelPreference = new ModelPreference(join(dataDirectory, 'model-preference.json'));
    // Unconditional: it is the one way to check which model a launch will start conversations on
    // without opening the picker. The read also warms the cache, so the first new conversation
    // does not wait on the file.
    void modelPreference
      .read()
      .then(remembered =>
        logger.warn(
          `CHAT: preferred model for new conversations: ${remembered ?? PREFERRED_MODEL} (${remembered ? 'remembered pick' : 'built-in default'})`
        )
      );
    // Beside the sessions directory rather than inside it: everything in there is migrated into
    // a scope folder on first use, and this records how the user likes to work rather than
    // anything belonging to one conversation or one account.
    const approvalModes = new ApprovalModePreference(join(dataDirectory, 'approval-mode.json'));
    const deferredTools = new DeferredToolsSetting({
      filePath: join(dataDirectory, 'deferred-tools.json'),
      getApiClient: () => auth.getApiClient(),
      getEnvironmentUrl: () => auth.getState().environment.url,
      logger,
      override: DEFERRED_TOOLS_OVERRIDE,
    });
    // Asked at launch so the first turn already has the server's answer.
    void deferredTools.refresh();
    this.slackConnection = new SlackConnectionStatus({
      getApiClient: () => auth.getApiClient(),
      getAccountKey: () => {
        const scope = sessionScopeFor(auth.getState());
        return scope && sessionScopeKey(scope);
      },
      logger,
    });
    this.slackConnection.refreshIfStale();
    // Scoped to the backend and the account, not just to this machine: one install reaches
    // production and a local server, and can be signed in as a different person on each. The
    // provider is read per operation, so a switch takes effect on the next list with nothing
    // here to invalidate. See main/chat/sessionScope for the key and the one-time migration.
    this.store = new SessionStore(
      join(dataDirectory, 'sessions'),
      PREFERRED_MODEL,
      randomUUID(),
      () => sessionScopeForChat(auth.getState()),
      approvalModes,
      REASONING_EFFORT,
      new PromptCacheTtlPreference(join(dataDirectory, 'prompt-cache-ttl.json')),
      // Runs before anything in this run reads a session folder: the last run may have stopped mid-turn.
      async scope => this.agentsRecovered((await startupSweep(scope, { logger })).blockedTasks)
    );
    keepSessionWritesIn(this.store);
    this.localUsage = new LocalUsageService({
      logger,
      scan: force => this.store.localUsage(force),
      scopeKey: () => {
        const scope = sessionScopeForChat(auth.getState());
        return scope ? sessionScopeKey(scope) : null;
      },
      // A host with no saved model servers names each server by its runtime id.
      serverNames: modelServerNames ?? (async () => new Map()),
    });
    this.access = new AccessStore(join(dataDirectory, 'tool-access.json'));
    this.turnExtensions = new TurnExtensionsPreference(join(dataDirectory, 'turn-extensions.json'));
    this.shellSandbox = new ShellSandboxPreference(join(dataDirectory, 'shell-sandbox.json'));
    const sandboxNetworkFile = join(dataDirectory, SANDBOX_NETWORK_FILE);
    this.sandboxNetwork = new SandboxNetworkStore(sandboxNetworkFile, environment.prerelease === true);

    // Declared before the two things that feed it, because both take it as a constructor
    // argument: the gate reports who is waiting on the user, the service reports who is
    // replying, and this turns the pair into the one status a sidebar row draws.
    this.activity = new SessionActivity((event, statusChanged) => {
      events.sessionStatus(event, statusChanged);
      // A session changes status only once the service below exists.
      this.service.sessionStatusChanged(event);
    });

    // Typed-ahead messages, on their own channel: this is per-session state that outlives any
    // one reply, so it travels beside the status pushes rather than inside the reply stream.
    this.queue = new MessageQueue(event => events.queueChanged(event));

    this.approvals = new ApprovalGate(
      {
        requested: sessionId => this.activity.approvalRequested(sessionId),
        settled: sessionId => this.activity.approvalSettled(sessionId),
      },
      this.store,
      undefined,
      // Read back by the startup sweep above when this run stops with a card still open.
      this.store
    );

    // Output and status go out on the same channel as reply tokens: a background process is
    // still something that conversation is doing, and a renderer that reloads re-subscribes to
    // one stream rather than two.
    // Holds Waiting across the wake's coalesce gap after a job ends on its own; see BackgroundJobsFeed.
    const backgroundJobs = new BackgroundJobsFeed(
      (sessionId, jobs) => this.activity.backgroundChanged(sessionId, jobs),
      BACKGROUND_EXIT_HOLD_MS
    );
    this.background = new BackgroundProcessRegistry({
      output: (sessionId, processId, stream, text) =>
        events.streamEvent(this.eventLog.append({ type: 'background-output', sessionId, processId, stream, text })),
      status: (sessionId, process) => {
        events.streamEvent(this.eventLog.append({ type: 'background-status', sessionId, process }));
        events.backgroundChanged?.(sessionId);
        // Only ever fires from start/finish, after `background` has been assigned.
        backgroundJobs.update(sessionId, this.background.wakingJobs(sessionId), process.status);
      },
      // Only ever fires once a process has run, long after the service below exists.
      exited: (sessionId, processId) => this.service.backgroundExited(sessionId, processId),
      changed: sessionId => events.backgroundChanged?.(sessionId),
    });
    this.foreground = new ForegroundCommandRegistry();

    const agentPullRequests: ChatServiceDeps['pullRequests'] = pullRequests && {
      bindForAgent: (sessionId, target, role) => pullRequests().bindForAgent(sessionId, target, role),
      dismiss: sessionId => pullRequests().dismiss(sessionId),
    };

    this.service = new ChatService({
      ...passedThrough,
      ...machine,
      store: this.store,
      access: this.access,
      logger,
      mintCompletionRun: createCompletionRunMinter(message =>
        logger.warn(`CHAT: could not mint a completion run: ${message}`)
      ),
      turnTiming: TURN_TIMING,
      preferredModel: PREFERRED_MODEL,
      modelMemory: modelPreference,
      turnExtensions: () => this.turnExtensions.read(),
      shellSandbox: () => this.shellSandbox.read(),
      sandboxNetwork: new SandboxNetworkGateway(
        this.sandboxNetwork,
        dataDirectory,
        message => logger.warn(message),
        undefined,
        undefined,
        undefined,
        platformProxyBridge()
      ),
      approvals: this.approvals,
      approvalLog: this.approvalLog,
      background: this.background,
      foreground: this.foreground,
      dependencies: new DependencyInstaller(this.background),
      activity: this.activity,
      queue: this.queue,
      pullRequests: agentPullRequests,
      ...(pullRequests ? { pullRequestOf: (sessionId: string) => pullRequests().bindingOf(sessionId) } : {}),
      // The data directory holds the auth vault. Without this a user who shares their home folder
      // would be one `cat` away from the access token, which breaks the rule that tokens never
      // leave the runtime's process.
      get protectedPaths() {
        return protection.tool.paths();
      },
      get unresolvedProtectedPaths() {
        return protection.tool.unresolved();
      },
      get uncoverablePaths() {
        return protection.permission.roots();
      },
      get deferredTools() {
        return deferredTools.current();
      },
      slackConnection: this.slackConnection,
      getApiClient: () => auth.getApiClient(),
      eventLog: this.eventLog,
      isDeviceLocal: () => sessionScopeForChat(auth.getState())?.local === true,
      getEnvironmentUrl: () => auth.getState().environment.url,
      emit: event => events.streamEvent(event),
      summaryChanged: summary => events.sessionSummary(summary),
      taskDecisionsChanged: decisions => events.taskDecisions(decisions),
      loopChanged: (sessionId, state) => events.loopChanged?.(sessionId, state),
      sessionClosed: hooks.sessionClosed,
      releaseSessionTerminals: hooks.releaseSessionTerminals,
    });
    if (this.recoveredAgents.length > 0) this.agentsRecovered(this.recoveredAgents.splice(0));
  }

  /**
   * Runs inside the store's first use of a scope folder, so it must not wait on the store: the
   * report is sent once that folder is ready, by a call left running.
   */
  private agentsRecovered(childIds: readonly string[]): void {
    if (childIds.length === 0) return;
    // A scope swept while ChatService was still being built is reported once it exists.
    if (!this.service) {
      this.recoveredAgents.push(...childIds);
      return;
    }
    void this.service.reportRecoveredAgents(childIds);
  }

  listSessions() {
    return this.service.listSessions();
  }

  listSessionPage(request: SessionPageRequest) {
    return this.service.listSessionPage(request);
  }

  getSession(sessionId: string, viewed: boolean) {
    return this.service.getSession(sessionId, viewed);
  }

  /** The held context notices in force for a session; see ContextNotices. */
  contextNotices(sessionId: string): ActiveContextNotice[] {
    return this.service.contextNoticesOf(sessionId);
  }

  createSession(mode?: Exclude<ChatSessionMode, 'code'>, options?: { temporary?: boolean }) {
    return this.service.createSession(mode, options);
  }

  /** A Code session, with its folder remembered for the recent list when the request chose one. */
  async createCodeSession(request: CreateCodeSessionRequest): Promise<CreateCodeSessionResult> {
    const result = await this.service.createCodeSession(request);
    await this.rememberRecentFolder(folderToRemember(request, result));
    return result;
  }

  inspectProject(directory: string) {
    return inspectProject(directory);
  }

  /**
   * This host's skills for a session or draft here; see ChatService.listSkills. Folders are held
   * to the rules the local IPC applies (parseSkillsScope): absolute, resolved, or nothing listed.
   */
  async listSkills(raw: SkillsScope): Promise<SkillsState> {
    const scope = parseSkillsScope(raw);
    return scope ? this.service.listSkills(scope) : NO_SKILLS;
  }

  async setProjectSkillsTrusted(
    raw: SkillsScope,
    trusted: boolean,
    expectedProjectDirectory: string
  ): Promise<SkillsState> {
    const scope = parseSkillsScope(raw);
    const target = skillsTrustTargetSchema.safeParse(expectedProjectDirectory);
    return scope && target.success ? this.service.setProjectSkillsTrusted(scope, trusted, target.data) : NO_SKILLS;
  }

  listRecentFolders(): Promise<RecentFolder[]> {
    return this.recentFolders.list();
  }

  /** A failure is logged, not thrown: the folder list is a convenience beside what the caller did. */
  async rememberRecentFolder(directory: string | null): Promise<void> {
    if (!directory) return;
    try {
      await this.recentFolders.record(directory);
    } catch (error) {
      this.logger.warn(`CHAT: could not remember recent folder: ${String(error)}`);
    }
  }

  /** Returns the list as it now stands. The folder's spare worktrees go with it. */
  async forgetRecentFolder(directory: string): Promise<RecentFolder[]> {
    await this.recentFolders.remove(directory);
    this.spareWorktrees
      ?.forget(directory)
      .catch(error => this.logger.warn(`CHAT: could not forget spare worktrees: ${String(error)}`));
    return this.recentFolders.list();
  }

  /** Only a repository with a conversation or a recent folder may be listed, pruned or revealed. */
  async isKnownRepository(directory: string): Promise<boolean> {
    const recent = await this.recentFolders.list();
    return this.service.isKnownRepository(
      directory,
      recent.map(folder => folder.path)
    );
  }

  browseDirectory(path?: string): Promise<BrowseDirectoryResult> {
    return browseDirectory(path, { homeDirectory: this.homeDirectory });
  }

  createDirectory(parent: string, name: string): Promise<CreateDirectoryResult> {
    return createDirectory(parent, name, { homeDirectory: this.homeDirectory });
  }

  renameSession(sessionId: string, title: string) {
    return this.service.renameSession(sessionId, title);
  }

  /** Archiving a parent with sub-sessions needs `decision.confirmed`; without it the result carries the question. */
  setSessionArchived(sessionId: string, archived: boolean, decision?: ArchiveDecision): Promise<SessionArchiveResult> {
    const reviews = this.pullRequests?.().reviews;
    return archiveFromSidebar(
      this.service,
      this.store,
      sessionId,
      archived,
      decision,
      reviews && (id => reviews.recordOf(id))
    );
  }

  /** `allowDiscard` only from a client that showed what cleanup discards; see ChatService.deleteSession. */
  async deleteSession(sessionId: string, removeWorktree: boolean, allowDiscard = false): Promise<void> {
    await this.service.deleteSession(sessionId, removeWorktree, { allowDiscard });
    await this.pullRequests?.().forget(sessionId);
  }

  async deleteSessionTree(
    sessionId: string,
    nestedIds: readonly string[],
    removeWorktree: boolean,
    nestedWorktreeIds: readonly string[],
    allowDiscard = false
  ) {
    const result = await this.service.deleteSessionTree(sessionId, nestedIds, removeWorktree, nestedWorktreeIds, {
      allowDiscard,
    });
    for (const id of result.deleted) await this.pullRequests?.().forget(id);
    return result;
  }

  sendMessage(request: SendMessageRequest) {
    return this.service.send(request.sessionId, request.text, request.attachments, {
      notes: rendererNotes(request.notes),
      ...(typeof request.typedText === 'string' ? { typedText: request.typedText.slice(0, request.text.length) } : {}),
    });
  }

  continueReply(sessionId: string) {
    return this.service.continueReply(sessionId);
  }

  editMessage(sessionId: string, messageId: string, text: string) {
    return this.service.editMessage(sessionId, messageId, text);
  }

  /** With `messageId`, refused unless that is still the reply a regenerate would replace. */
  regenerateReply(sessionId: string, messageId?: string) {
    return this.service.regenerateReply(sessionId, messageId);
  }

  /** `/loop`: a refusal is a result, never thrown; see LoopResult. */
  loopCommand(sessionId: string, command: string) {
    return this.service.loopCommand(sessionId, command);
  }

  getLoop(sessionId: string) {
    return this.service.getLoop(sessionId);
  }

  /** `/clear`: refused as a result, never thrown; see ContextBoundaryResult. */
  clearContext(sessionId: string) {
    return this.service.clearContext(sessionId);
  }

  /** `/compact`: all or nothing, and refused while a turn is replying. */
  compactContext(sessionId: string, focus?: string) {
    return this.service.compactContext(sessionId, focus);
  }

  /** Null when nothing was applied: an unknown session, or a newer change to it superseded this one. */
  setSessionHistory(sessionId: string, enabled: boolean) {
    return this.service.setSessionHistory(sessionId, enabled);
  }

  searchHistory(query: string, limit?: number) {
    return this.service.searchHistory(query, limit);
  }

  historyState() {
    return this.availableHistory().state();
  }

  clearHistory() {
    return this.availableHistory().clear();
  }

  searchMessages(query: string, mode: string, limit?: number) {
    return this.availableMessageSearch().search(query, mode, limit);
  }

  messageSearchState() {
    return this.availableMessageSearch().state();
  }

  setMessageSearch(patch: MessageSearchPatch) {
    return this.availableMessageSearch().set(patch);
  }

  private availableMessageSearch(): MessageSearchControl {
    if (!this.messageSearch) throw new Error('Local history is unavailable.');
    return this.messageSearch;
  }

  /** False when the index could not open; the history methods then answer capabilityUnavailable. */
  get hasHistory(): boolean {
    return this.history !== undefined;
  }

  private availableHistory(): NonNullable<HostCollaborators['history']> {
    if (!this.history) throw new Error('Local history is unavailable.');
    return this.history;
  }

  /** Null for an unknown session. */
  setSessionPinned(sessionId: string, pinned: boolean) {
    return this.service.setSessionPinned(sessionId, pinned);
  }

  /** The user's decision about a worker's task (never the worker's report); throws a plain error when it cannot apply. */
  actOnTask(sessionId: string, action: UserTaskAction) {
    return this.service.actOnTask(null, sessionId, action);
  }

  /** Null for an unknown session. */
  configureSession(sessionId: string, patch: SessionSettingsPatch) {
    return this.service.configureSession(sessionId, patch);
  }

  /** `content: null` when the file is gone. */
  async readAttachment(
    sessionId: string,
    attachmentId: string
  ): Promise<StoredAttachmentContent | { ok: true; content: null }> {
    const store = this.attachmentStore();
    // A PDF is refused anyway, so its signature is checked before the whole file is read.
    const head = await store.readHead(sessionId, attachmentId, PDF_SIGNATURE.length);
    if (head && startsWithPdfSignature(head)) return { ok: false, reason: 'notReadable' };
    const bytes = head && (await store.read(sessionId, attachmentId));
    return bytes ? storedAttachmentContent(bytes) : { ok: true, content: null };
  }

  /**
   * disposeDraft marks the draft discarded before its first await, so it starts first: an upload
   * that begins after that is refused, and the abort then drops the ones already open.
   */
  async discardDraftAttachments(draftId: string): Promise<void> {
    const disposing = this.attachmentStore().disposeDraft(draftId);
    await Promise.all([disposing, this.uploads?.abortSession(draftId)]);
  }

  discardAttachment(sessionId: string, attachmentId: string): Promise<void> {
    return this.attachmentStore().discard(sessionId, attachmentId);
  }

  copyDraftAttachments(draftId: string, sessionId: string, attachmentIds: string[]): Promise<void> {
    return this.attachmentStore().copyDraft(draftId, sessionId, attachmentIds);
  }

  /** An image this machine saved, attached as the image menu's Attach does. */
  attachStoredImage(sessionId: string, ref: unknown) {
    return attachStoredImage(sessionId, ref, {
      media: this.media ?? null,
      attachments: this.attachmentStore(),
      readFile,
    });
  }

  /** A file a reply named, attached when it is inside a folder shared with the session. */
  attachFilePath(sessionId: string, path: string) {
    const store = this.attachmentStore();
    return attachFilePath(sessionId, path, {
      scopeFor: id => this.service.fileLinkScope(id),
      protectedPaths: () => this.protection.tool.paths(),
      home: this.homeDirectory,
      stat: candidate => stat(candidate),
      attach: (id, found) => store.add(id, [{ source: 'path', path: found }]),
    });
  }

  private attachmentStore(): AttachmentStore {
    if (!this.attachments) throw new Error('This host keeps no attachments.');
    return this.attachments;
  }

  stopReply(sessionId: string): void {
    this.service.stop(sessionId);
  }

  answerTaskDecision(sessionId: string, decisionId: string, answer: TaskDecisionAnswer): Promise<void> {
    return this.service.answerTaskDecision(sessionId, decisionId, answer);
  }

  /** Every decision a worker in the signed-in account waits on the user for. */
  listTaskDecisions(): Promise<PendingTaskDecision[]> {
    return this.service.listTaskDecisions();
  }

  /** The events after `after` for a resubscribing client, or what it must reload when they are gone. */
  eventsSince(sessionId: string, after: EventCursor) {
    return this.service.eventsSince(sessionId, after);
  }

  /** The one path that answers a tool approval, whichever surface the answer came from. */
  respondToApproval(approvalId: string, answer: ChatApprovalAnswer) {
    return this.approvals.resolve(approvalId, answer);
  }

  /** Resolves once the process is gone; one that had already ended is returned as it is. */
  async stopBackgroundProcess(sessionId: string, processId: string): Promise<StopBackgroundResult> {
    const process = await this.background.kill(processId, sessionId);
    return process ? { ok: true, process } : { ok: false, reason: 'notFound' };
  }

  listBackgroundProcesses(sessionId: string): BackgroundProcessInfo[] {
    return this.background.list(sessionId);
  }

  /** Null for a process the session does not own; see BackgroundProcessRegistry.readForPanel. */
  readBackgroundOutput(sessionId: string, processId: string, cursor?: number) {
    return this.background.readForPanel(processId, sessionId, cursor, BACKGROUND_READ_CHARS);
  }

  /** Never throws: a refusal is an answer the user is entitled to read. */
  moveToBackground(sessionId: string, callId: string): ChatMoveToBackgroundResult {
    return this.foreground.moveToBackground(sessionId, callId);
  }

  sessionStatuses() {
    return this.service.sessionStatuses();
  }

  async draftDefaults() {
    return this.store.defaultsForNewSession(await this.service.modelForNewSession());
  }

  /** Where the session's running turn starts in its event log; see session/turnCursor. */
  turnCursor(sessionId: string): OpenTurn | null {
    return this.eventLog.turnCursor(sessionId, this.activity.turnInProgress(sessionId));
  }

  listModels(force: boolean | 'local') {
    return this.service.listModels(force);
  }

  listWebChatModels(force: boolean) {
    return this.service.listWebChatModels(force);
  }

  queuedMessages(sessionId: string) {
    return this.service.queuedMessages(sessionId);
  }

  cancelQueued(sessionId: string, queuedId: string): void {
    this.service.cancelQueued(sessionId, queuedId);
  }

  sendQueuedNow(sessionId: string, queuedId: string): void {
    this.service.sendQueuedNow(sessionId, queuedId);
  }
}
