/* eslint-disable @typescript-eslint/no-explicit-any */

// Suppress punycode deprecation warning from dependencies
process.removeAllListeners('warning');
process.on('warning', warning => {
  // Only suppress punycode deprecation warnings
  if (warning.name === 'DeprecationWarning' && warning.message.includes('punycode')) {
    return;
  }
  console.warn(warning);
});

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { render, Box, Text, useApp, useInput } from 'ink';
import { fullscreenEnabled, renderFullscreen } from './fullscreen.js';
import { randomBytes } from 'crypto';
import { existsSync, promises as fs } from 'fs';
import { homedir } from 'os';
import path from 'path';
import {
  App,
  TrustLocationSelector,
  FolderTrustPrompt,
  McpApprovalPrompt,
  RewindSelector,
  SessionSelector,
  EnvironmentPicker,
  ModelPicker,
} from './components';
import type { PermissionResponse, EnvChoice, FolderTrustChoice, McpApprovalChoice } from './components';
import type { PendingMcpApproval } from './storage/ConfigStore';
import type { UserQuestionPayload, UserQuestionResponse } from '@bike4mind/services/llm';
import { getShellSessionManager } from '@bike4mind/services/llm/tools/cliTools';
import { LoginFlow } from './components/LoginFlow';
import {
  SessionStore,
  ConfigStore,
  CommandHistoryStore,
  buildGlobalConfigPatch,
  PENDING_ASSISTANT_CONTENT,
} from './storage';
import type { Session, Message, CliConfig, ProjectConfig, ProjectLocalConfig, SessionHandoff } from './storage';
import { CheckpointStore } from './storage/CheckpointStore.js';
import { ImageStore } from './storage/ImageStore.js';
import { CustomCommandStore } from './storage/CustomCommandStore.js';
import { RemoteSkillSource } from './storage/RemoteSkillSource.js';
import { ReActAgent } from '@bike4mind/agents';
import {
  ToolCatalog,
  wrapTools,
  type PermissionPromptKind,
  type PermissionPromptOptions,
  type WrapToolDeps,
} from './tools/gateway/index.js';
import { gateFeatureTools, reloadFeatureTools } from './features/gateFeatureTools.js';
import { buildSystemPrompt } from './core/prompts';
import { getPlanModeFilePath } from './utils/planMode.js';
import { whoamiReport } from './utils/whoami.js';
import {
  PermissionManager,
  type AgentContext,
  buildCliToolList,
  resolveApiEndpoint,
  requireApiUrl,
  ApiEndpointUnconfiguredError,
  getEnvironmentName,
  getCreditsUrl,
  parseApiUrl,
  processFileReferences,
  formatStep,
  resolveModelCommand,
  performModelSwitch,
  modelSavePatch,
  MODEL_SWITCH_BUSY_MESSAGE,
} from './utils';
import { getTokenCounter } from './utils/tokenCounter.js';
import { reportCommandErrors } from './utils/reportCommandErrors.js';
import { ConversationContext, reconstructTurnBlocks } from './context/ConversationContext.js';
import { createReactiveCompactionHandler } from './utils/reactiveCompaction.js';
import { buildWorkflowState } from './utils/workflowState.js';
import { getProcessHooks } from './utils/processHooks.js';
import { isValidSessionId, SESSION_ID_PATTERN } from './utils/validateSessionId.js';
import {
  buildHandoffPrompt,
  parseHandoffResponse,
  formatHandoffOutput,
  SHORT_SESSION_THRESHOLD,
  buildLocalHandoff,
  writeLocalHandoffFile,
  isLlmUnavailableError,
} from './utils/handoff.js';
import { substituteArguments } from './utils/argumentSubstitution.js';
import { McpManager } from './utils/mcpAdapter';
import { ImageRenderer } from './utils/imageRenderer.js';
import { MessageBuilder } from './utils/messageBuilder.js';

/**
 * Render the first question from a UserQuestion payload as a 240-char-capped
 * summary for tavern status events. Returns undefined if the payload has no
 * questions (defensive: payload.questions[0]?.question is typed string but
 * the array itself can be empty).
 */
function summarizeUserQuestion(payload: UserQuestionPayload): string | undefined {
  const first = payload.questions?.[0]?.question;
  return first ? first.slice(0, 240) : undefined;
}

/**
 * Render the B4M ASCII banner with an optional startup log column to the right.
 * Used on startup and after /clear so the user always sees the banner at the
 * top of a fresh session.
 */
function renderBanner(startupLog: string[] = []): void {
  const bannerLines: Array<{ text: string; ansi: string }> = [
    { text: '██████╗ ██╗  ██╗███╗   ███╗', ansi: '\x1b[36m\x1b[1m' },
    { text: '██╔══██╗██║  ██║████╗ ████║', ansi: '\x1b[36m\x1b[1m' },
    { text: '██████╔╝███████║██╔████╔██║', ansi: '\x1b[36m\x1b[1m' },
    { text: '██╔══██╗╚════██║██║╚██╔╝██║', ansi: '\x1b[36m\x1b[1m' },
    { text: '██████╔╝     ██║██║ ╚═╝ ██║', ansi: '\x1b[36m\x1b[1m' },
    { text: '╚═════╝      ╚═╝╚═╝     ╚═╝', ansi: '\x1b[36m\x1b[1m' },
    { text: '', ansi: '' },
    { text: `v${packageJson.version} - AI-Powered CLI`, ansi: '\x1b[2m' },
    { text: '/help for more information', ansi: '\x1b[2m' },
  ];
  const bannerWidth = 30;
  const termWidth = process.stdout.columns || 80;
  const rightColWidth = termWidth - bannerWidth - 2;

  const truncate = (str: string, max: number) => {
    if (str.length > max) return str.slice(0, max - 1) + '…';
    return str;
  };

  const totalLines = Math.max(bannerLines.length, startupLog.length);
  for (let i = 0; i < totalLines; i++) {
    const banner = bannerLines[i];
    const leftText = banner?.text || '';
    const leftAnsi = banner?.ansi || '';
    const right = startupLog[i] || '';
    const coloredLeft = leftText ? `${leftAnsi}${leftText}\x1b[0m` : '';
    const gap = ' '.repeat(bannerWidth - leftText.length + 2);
    console.log(coloredLeft + gap + truncate(sanitizeTerminalText(right), rightColWidth));
  }
}

import { useCliStore } from './store';
import { ServerLlmBackend } from './llm/ServerLlmBackend';
import { NotifyingLlmBackend } from './llm/NotifyingLlmBackend.js';
import { MultiLlmBackend } from './llm/MultiLlmBackend.js';
import { FallbackLlmBackend } from './llm/FallbackLlmBackend.js';
import { type ICompletionOptionTools } from '@bike4mind/llm-adapters';
import { WebSocketConnectionManager } from './ws/WebSocketConnectionManager';
import { setWebSocketToolExecutor } from './llm/ToolRouter';
import { ApiClient } from './auth/ApiClient';
import { warmFileCache } from './utils/fileSearch.js';
import { runBangCommand, killRunningBangCommands } from './utils/runBangCommand.js';
import { whenTurnIdle } from './session/whenTurnIdle.js';
import { holdIdleSession, type IdleSessionClaim } from './session/holdIdleSession.js';
import { isAxiosError } from 'axios';
import { logger } from './utils/Logger';
import { sanitizeTerminalText } from './utils/sanitizeTerminalText.js';
import { startPeonNotifier, emitPeonSessionEnd } from './utils/peonNotifier';
import { untrustToolMessage } from './utils/untrustToolMessage';
import packageJson from '../package.json';
import type { ICreditTransactionResponse, ModelInfo } from '@bike4mind/common';
import { CREDIT_DEDUCT_TRANSACTION_TYPES, tokenEstimateMultiplier } from '@bike4mind/common';
import { USAGE_DAYS, MODEL_NAME_COLUMN_WIDTH, USAGE_CACHE_TTL } from './config/constants';
import { mergeCommands, rewireReservedNames } from './config/commands.js';
import { SubagentOrchestrator } from './agents/SubagentOrchestrator.js';
import { AgentStore } from './agents/AgentStore.js';
import { createAgentDelegateTool } from './agents/delegateTool.js';
import { createDynamicAgentTool } from './agents/dynamicAgentTool.js';
import { BackgroundAgentManager } from './agents/BackgroundAgentManager.js';
import { createBackgroundAgentTools } from './agents/backgroundTools.js';
import { createResumeAgentTool } from './agents/resumeAgentTool.js';
import { createCoordinateTaskTool } from './agents/coordinatorTool.js';
import { parseAgentConfig } from './tools/skillTool.js';
import { deferredToolRegistry } from './tools/deferredToolRegistry.js';
import {
  createWriteTodosTool,
  createTodoStore,
  resetTodoStore,
  createSkillTool,
  createFindDefinitionTool,
  createGetFileStructureTool,
  createDecisionLogTool,
  createDecisionStore,
  createBlockerTools,
  createBlockerStore,
  createReviewGateTool,
  createReviewGateStore,
  createWorkItemTools,
} from './tools';
import { WorkItemsClient } from './api/WorkItemsClient.js';
import { PostEditDiagnostics } from './diagnostics/PostEditDiagnostics.js';
import { buildSkillsPromptSection } from './core/skillsPrompt';
import { getStartupUpdateStatus } from './utils/updateChecker.js';
import { FeatureModuleRegistry } from './features/FeatureModuleRegistry.js';
import { buildFeatureRegistry } from './features/buildFeatureRegistry.js';
import { createBuiltinModules } from './features/createBuiltinModules.js';
import { PluginStore, type PluginDescriptor } from './plugins/PluginStore.js';
import { bridgePresence } from './features/bridgePresence/index.js';
import { buildLlmBackend, type BuildLlmBackendResult } from './bootstrap/buildLlmBackend.js';
import {
  LOCAL_SESSION_CONTINUES,
  LOGGED_OUT_RESTART,
  loginBlocked,
  NoLocalModelsError,
  SIGN_IN_DURING_TURN,
  SIGN_IN_EXPIRED,
  SIGNED_OUT_BANNER,
  signedOutCommandMessage,
  signedOutNoMatchMessage,
  signInUncheckedLoginMessage,
  signInUncheckedMessage,
} from './bootstrap/signedOutLocal.js';
import { checkSavedSignIn, settleSignInRefresh, startupMode } from './auth/savedSignIn.js';
import { extractErrorMessage } from '@bike4mind/utils';
import { buildSandbox } from './bootstrap/buildSandbox.js';
import { buildSupportingStores } from './bootstrap/buildSupportingStores.js';
import { buildAgent } from './bootstrap/buildAgent.js';
import { buildToolSearch } from './bootstrap/buildToolSearch.js';
import { wireAgentEvents } from './bootstrap/wireAgentEvents.js';
import {
  decideFolderTrustGate,
  hostInertNotice,
  isHostLaunchWithQueuedPrompt,
  shouldPromptMcpApproval,
  signInStart,
} from './bootstrap/startupTrustGates.js';
import { dispatch as dispatchCommand } from './commands/registry.js';
import { handleSandboxNetworkCommand } from './commands/sandboxNetworkCommand.js';
import { handleSandboxTrustDomainCommand } from './commands/sandboxTrustDomainCommand.js';
import { SESSION_RELEASE_TIMEOUT_MS, restartAfterSignIn } from './session/restartAfterSignIn.js';
import { releaseSession, type SessionResources } from './session/releaseSession.js';
import {
  forgetBackgroundCompletions,
  forgetReleasedAgents,
  sessionBackgroundCallbacks,
} from './session/backgroundCallbacks.js';
import { settlePendingPrompts } from './session/pendingPrompts.js';
import { runTurn, runPeerTurn, type TurnContext } from './session/turnController.js';
import { PeerService } from './peers/PeerService.js';
import { preparePeerRoot } from './peers/transport.js';
import { createPeerIdentity, peerAccountId, peerAccountScope } from './peers/scope.js';
import { createPeerTools, PEER_TOOL_NAMES, syncPeerTools } from './tools/peerTools.js';
import {
  createFreshSession,
  resumeSession,
  compactSession,
  rewindSession,
  type SessionLifecycleContext,
} from './session/lifecycle.js';
import { runWithModelOverride } from './session/modelOverride.js';
import { printDecisions, printBlockers, printReviewGates } from './commands/handlers/workflowViews.js';

interface PermissionPromptState {
  id: string;
  toolName: string;
  args: unknown;
  preview?: string;
  canBeTrusted: boolean;
  sessionScope?: string[] | null;
  kind?: PermissionPromptKind;
  resolve: (response: { action: PermissionResponse }) => void;
}

interface TrustLocationSelectorState {
  toolName: string;
  resolve: (location: 'local' | 'project' | 'global' | null) => void;
}

interface RewindSelectorState {
  resolve: (messageIndex: number | null) => void;
}

interface SessionSelectorState {
  sessions: Session[];
  resolve: (session: Session | null) => void;
}

interface CliState {
  // NOTE: the active session is NOT stored here. It lives solely in the Zustand
  // store (`useCliStore`) as the single source of truth. Read it imperatively
  // via `useCliStore.getState().session` and write it via `setStoreSession`.
  // Rendering subscribes to the store directly (see App.tsx). See issue #227.
  sessionStore: SessionStore;
  configStore: ConfigStore;
  commandHistoryStore: CommandHistoryStore;
  customCommandStore: CustomCommandStore;
  imageStore: ImageStore | null; // Lazy-loaded on first image upload
  imageRenderer: ImageRenderer;
  messageBuilder: MessageBuilder | null;
  agent: ReActAgent | null;
  mcpManager: McpManager | null;
  permissionManager: PermissionManager | null;
  /** Tool descriptors for this process; the permission manager and the agent's read-only predicate share it. */
  toolCatalog: ToolCatalog;
  permissionPrompt: PermissionPromptState | null;
  trustLocationSelector: TrustLocationSelectorState | null;
  /** Startup folder-trust prompt for an untrusted project shipping b4m files. */
  folderTrustPrompt: { projectRoot: string } | null;
  /** Startup approval prompt for repo MCP servers whose exact definition is unapproved. */
  mcpApprovalPrompt: { projectRoot: string; servers: PendingMcpApproval[] } | null;
  rewindSelector: RewindSelectorState | null;
  sessionSelector: SessionSelectorState | null;
  showLoginFlow?: boolean;
  showEnvironmentPicker?: boolean; // Backend picker on a fresh install or when no endpoint is configured
  showModelPicker?: boolean; // Interactive model picker opened by /model with no argument
  config?: CliConfig; // Cached config for synchronous access
  availableModels?: ModelInfo[]; // Models fetched from API at startup
  prefillInput?: string; // Pre-fill input (e.g., from rewind)
  orchestrator: SubagentOrchestrator | null; // Subagent orchestrator for delegation
  agentStore: AgentStore | null; // Store for agent definitions
  abortController: AbortController | null; // Current operation abort controller
  contextContent: string; // Raw CLAUDE.md content for compact instructions extraction
  backgroundManager: BackgroundAgentManager | null; // Background agent manager for grouped notifications
  sandboxOrchestrator: import('./sandbox/SandboxOrchestrator.js').SandboxOrchestrator | null; // Sandbox orchestrator for OS-level isolation
  wsManager: WebSocketConnectionManager | null; // Feature-event socket; completions use SSE
  checkpointStore: CheckpointStore | null; // File change checkpointing for undo/restore
  additionalDirectories: string[]; // Additional directories for file access (from --add-dir or /add-dir)
  featureRegistry: FeatureModuleRegistry | null; // Opt-in feature module registry
  /** Gateway deps the feature-module tools are wrapped with; the /config hot-reload reuses them. */
  featureToolWrapDeps: WrapToolDeps | null;
  /** Names of the feature tools the gateway installed; the /config hot-reload removes only these. */
  featureToolNames: ReadonlySet<string>;
  pluginDescriptors: PluginDescriptor[]; // Installed plugins discovered at bootstrap (installs need a restart)
  /** This session started signed out and chats with local models only. */
  signedOutLocal: boolean;
}

// Global state for exit handling (outside React for immediate response)
let exitTimestamp: number | null = null;
// Re-entrance guard: once the exit chain (handoff prompt -> cleanup -> exit) is
// running, further Ctrl+C presses must not start a second concurrent chain.
let exitInProgress = false;
const EXIT_TIMEOUT_MS = 2000; // 2 seconds like Claude Code
// Bound the handoff prompt so a stuck UI / abandoned terminal can never hang
// the exit chain. Hoisted to module-level so tests can reference it.
const EXIT_HANDOFF_PROMPT_TIMEOUT_MS = 30_000;

// Cache for usage data to avoid redundant API calls
interface UsageCacheEntry {
  data: {
    currentCredits: number;
    transactions: ICreditTransactionResponse[];
  };
  timestamp: number;
}

let usageCache: UsageCacheEntry | null = null;

function CliApp() {
  const { exit } = useApp();
  const imageRenderer = new ImageRenderer();

  const [state, setState] = useState<CliState>({
    sessionStore: new SessionStore(),
    configStore: new ConfigStore(),
    commandHistoryStore: new CommandHistoryStore(),
    customCommandStore: new CustomCommandStore(),
    imageStore: null as any, // Lazy-loaded on first use
    imageRenderer,
    messageBuilder: null,
    agent: null,
    mcpManager: null,
    permissionManager: null,
    toolCatalog: new ToolCatalog(),
    permissionPrompt: null,
    trustLocationSelector: null,
    folderTrustPrompt: null,
    mcpApprovalPrompt: null,
    rewindSelector: null,
    sessionSelector: null,
    orchestrator: null,
    agentStore: null,
    abortController: null,
    contextContent: '',
    backgroundManager: null,
    sandboxOrchestrator: null,
    wsManager: null,
    checkpointStore: null,
    additionalDirectories: [],
    featureRegistry: null,
    featureToolWrapDeps: null,
    featureToolNames: new Set(),
    pluginDescriptors: [],
    signedOutLocal: false,
  });

  const [isInitialized, setIsInitialized] = useState(false);
  const [initError, setInitError] = useState<string | null>(null);
  const [commandHistory, setCommandHistory] = useState<string[]>([]);

  // Guard to prevent race condition when initializing ImageStore
  const imageStoreInitPromise = useRef<Promise<ImageStore> | null>(null);

  // Durable workflow stores - refs so they're accessible across all callbacks
  // Guards the one-time startup folder-trust prompt so re-runs of init() (login
  // flow, env picker) don't re-show it. A ref (not React state) so it survives
  // init()'s stable closure.
  const folderTrustResolvedRef = useRef(false);
  const mcpApprovalResolvedRef = useRef(false);
  const detectedOllamaRef = useRef<BuildLlmBackendResult['detectedOllama']>(null);
  const initGenerationRef = useRef(0);
  const todoStoreRef = useRef(createTodoStore(items => useCliStore.getState().setPlan(items)));
  const decisionStoreRef = useRef(createDecisionStore());
  const blockerStoreRef = useRef(createBlockerStore());
  const reviewGateStoreRef = useRef(createReviewGateStore());
  const postEditDiagnosticsRef = useRef(new PostEditDiagnostics({ workspaceRoot: process.cwd() }));
  const peerServiceRef = useRef<PeerService | null>(null);
  const peerConversationEpochRef = useRef(0);
  const peerEnrollmentEpochRef = useRef(0);
  const peerToolsBindingRef = useRef<((enabled: boolean) => void) | null>(null);
  const peerStoppingRef = useRef(false);
  const peerReadyRef = useRef<() => boolean>(() => false);
  const peerTurnContextRef = useRef<() => TurnContext>(() => {
    throw new Error('CLI not ready');
  });
  const peerScopeRef = useRef('');
  const peerGenerationRef = useRef(0);
  const currentPeerScope = JSON.stringify([
    state.signedOutLocal ? state.config?.userId : (state.config?.auth?.userId ?? state.config?.userId),
    state.signedOutLocal,
    state.config?.apiConfig,
    state.additionalDirectories,
    state.config?.defaultModel,
  ]);
  const livePeerScopeRef = useRef(currentPeerScope);
  livePeerScopeRef.current = currentPeerScope;

  const stopPeers = async (reason?: string) => {
    ++peerEnrollmentEpochRef.current;
    const service = peerServiceRef.current;
    peerServiceRef.current = null;
    peerToolsBindingRef.current?.(false);
    if (service && reason)
      console.log(
        `Peer messaging disabled: ${reason} Pending messages will not replay automatically. Use /peers on to re-enroll.`
      );
    if (service) await service.close();
  };

  useEffect(() => {
    const unsubscribe = useCliStore.subscribe((next, previous) => {
      if (next.session?.id !== previous.session?.id)
        void stopPeers('the active conversation changed.').catch(error =>
          console.error(`Peer cleanup failed: ${String(error)}`)
        );
      else if (next.session?.model !== previous.session?.model)
        void stopPeers('the active model changed.').catch(error =>
          console.error(`Peer cleanup failed: ${String(error)}`)
        );
    });
    return () => {
      unsubscribe();
      void stopPeers().catch(() => {});
    };
  }, []);

  useEffect(() => {
    if (peerServiceRef.current && peerScopeRef.current !== currentPeerScope) {
      void stopPeers('the account, model, or granted folders changed.').catch(() => {});
    }
  }, [currentPeerScope]);

  // Use Zustand store for UI state. The session is the single source of truth;
  // handlers read the latest value via `useCliStore.getState().session` and
  // write via `setStoreSession`. Message rendering subscribes to the store
  // directly in App.tsx, so CliApp deliberately does NOT subscribe to the
  // session here (that would re-render the whole app on every streaming step).
  const setStoreSession = useCliStore(state => state.setSession);
  const enqueuePermissionPrompt = useCliStore(state => state.enqueuePermissionPrompt);
  const enqueueUserQuestionPrompt = useCliStore(state => state.enqueueUserQuestionPrompt);
  const dequeueUserQuestionPrompt = useCliStore(state => state.dequeueUserQuestionPrompt);
  const enqueueReviewGatePrompt = useCliStore(state => state.enqueueReviewGatePrompt);
  const dequeueReviewGatePrompt = useCliStore(state => state.dequeueReviewGatePrompt);
  const setShowConfigEditor = useCliStore(state => state.setShowConfigEditor);
  const setShowMcpViewer = useCliStore(state => state.setShowMcpViewer);
  const setExitRequested = useCliStore(state => state.setExitRequested);

  // Everything the running session holds. Shell sessions are SIGTERMed by process group so a `pnpm dev` or
  // watcher is not orphaned; bridge presence is stopped so the tavern sprite despawns promptly.
  const sessionResources = (reason: 'cli_exit' | 'sign_in'): SessionResources => {
    // session is read fresh from the store, so it is intentionally not a dependency of the callers.
    const session = useCliStore.getState().session;
    return {
      abortTurn: reason === 'sign_in' ? () => abortControllerRef.current?.abort() : null,
      killShellSessions: () => {
        const shells = getShellSessionManager();
        const running = shells.runningCount();
        shells.killAll();
        return running;
      },
      killBangCommands: killRunningBangCommands,
      commandHistory: state.commandHistoryStore,
      saveSession: session ? () => state.sessionStore.save(session) : null,
      mcpManager: state.mcpManager,
      featureRegistry: state.featureRegistry,
      wsManager: state.wsManager,
      clearWebSocketToolExecutor: () => setWebSocketToolExecutor(null),
      stopBridgePresence: async () => {
        await Promise.allSettled([stopPeers(), bridgePresence.stop(reason)]);
      },
      agent: state.agent,
      backgroundManager: state.backgroundManager,
      // The image store outlives a sign-in restart: init() does not open a new one.
      imageStore: reason === 'cli_exit' ? state.imageStore : null,
    };
  };

  // Cleanup function to close all handles and allow natural process exit
  const performCleanup = useCallback(async () => {
    peerStoppingRef.current = true;
    await Promise.allSettled([stopPeers(), releaseSession(sessionResources('cli_exit'), 500)]);
    await settleSignInRefresh();

    // Force exit after a short delay if process hasn't exited naturally
    // This handles any remaining open handles we can't close
    setTimeout(() => {
      process.exit(0);
    }, 100);
  }, [
    state.sessionStore,
    state.commandHistoryStore,
    state.mcpManager,
    state.agent,
    state.imageStore,
    state.wsManager,
    state.featureRegistry,
    state.backgroundManager,
  ]);

  // Mirror background shell-session lifecycle into the store so the UI can render
  // live indicators. The manager is a process-global singleton shared with the
  // bash_execute tools, so we subscribe once for the app's lifetime.
  useEffect(() => {
    const unsubscribe = getShellSessionManager().subscribe(session => {
      useCliStore.getState().upsertBackgroundShell(session);
    });
    return unsubscribe;
  }, []);

  // Handle Ctrl+C and ESC using Ink's useInput
  useInput((input, key) => {
    // Check for ESC key - abort current operation or clear paste
    if (key.escape) {
      // The sign-in screens handle their own Esc; this one must not also abort the turn or clear the paste.
      if (state.showLoginFlow || state.showEnvironmentPicker) return;
      const store = useCliStore.getState();
      if (store.pastedContent) {
        store.clearPaste();
        return;
      }
      // ESC means "stop everything", not "skip this one and continue with
      // the next": queued messages go back into the input, where the user can
      // edit and resend them or clear them with Ctrl+C. Restored before the
      // abort so no steer can be delivered to the turn being cancelled.
      store.restoreQueueToInput();
      if (state.abortController) {
        logger.debug('[ABORT] ESC pressed - aborting current operation...');
        state.abortController.abort();
        setState(prev => ({ ...prev, abortController: null }));
        // Clear thinking state immediately so UI updates. The turn may still
        // be unwinding; runTurn queues anything submitted meanwhile.
        store.setIsThinking(false);
      }
      return;
    }

    // Check for Ctrl+C
    if (key.ctrl && input === 'c') {
      // Re-entrance guard: a previous Ctrl+C has already kicked off the exit
      // chain. Ignore further presses so we don't open a second handoff
      // prompt or run cleanup twice.
      if (exitInProgress) return;

      const now = Date.now();

      // Check if this is within timeout window of first Ctrl+C
      if (exitTimestamp && now - exitTimestamp < EXIT_TIMEOUT_MS) {
        // Second Ctrl+C within timeout: cleanup and exit
        logger.debug('[EXIT] Second Ctrl+C - cleaning up and exiting...');
        exitInProgress = true;
        exitTimestamp = null;
        // Don't await maybePromptExitHandoff outside async context; chain it.
        // performCleanup has built-in setTimeout to force exit if cleanup hangs.
        maybePromptExitHandoff()
          .catch(err => {
            logger.debug(`[EXIT] Handoff prompt error: ${err instanceof Error ? err.message : String(err)}`);
          })
          .then(() => performCleanup())
          .then(() => {
            exit(); // Let Ink unmount and process exit naturally
          });
      } else {
        // First Ctrl+C or timeout expired: clear input, show warning and reset timer
        logger.debug('[EXIT] First Ctrl+C - press again to exit');

        // Clear input and paste state if there's any text
        const store = useCliStore.getState();
        if (store.inputValue.length > 0 || store.pastedContent) {
          store.clearInput();
        }

        exitTimestamp = now;
        setExitRequested(true);

        // Reset warning after timeout
        setTimeout(() => {
          exitTimestamp = null;
          setExitRequested(false);
        }, EXIT_TIMEOUT_MS);
      }
    }
  });

  // Initialize CLI (extracted from useEffect to make it callable from login flow)
  const init = useCallback(async () => {
    try {
      // Collect startup messages for two-column display
      const startupLog: string[] = [];

      // Load configuration
      const config = await state.configStore.load();

      // Folder-trust gate: when an untrusted project ships repo-committed b4m
      // files, prompt ONCE (interactive TTY only) before anything repo-sourced
      // loads. Non-interactive stays untrusted (fail-safe). The ref guard keeps
      // re-runs of init() (login/env-picker) from re-showing the prompt. A host
      // launch with a queued prompt gets the "Not now" outcome without the
      // prompt, so the queued turn is not left waiting on an unseen question.
      const isTty = Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY);
      const hostLaunch = isHostLaunchWithQueuedPrompt();
      const folderTrustGate = decideFolderTrustGate({
        alreadyResolved: folderTrustResolvedRef.current,
        projectTrusted: state.configStore.isProjectTrusted(),
        projectHasB4mFiles: state.configStore.projectHasB4mFiles(),
        isTty,
        hostLaunch,
      });
      if (folderTrustGate === 'inert') {
        folderTrustResolvedRef.current = true;
        console.log(`\n${hostInertNotice(state.configStore.getProjectRealPath() ?? process.cwd())}\n`);
      } else if (folderTrustGate === 'prompt') {
        folderTrustResolvedRef.current = true;
        setState(prev => ({
          ...prev,
          folderTrustPrompt: { projectRoot: state.configStore.getProjectRealPath() ?? process.cwd() },
          config,
        }));
        return;
      }

      // MCP definition gate: repo MCP servers in a trusted project spawn only once
      // their exact definition is approved. Prompt once on a TTY, before
      // McpManager is built, so approved servers start this launch; otherwise
      // they stay off and we warn.
      const pendingMcp = state.configStore.getPendingMcpApprovals();
      if (
        shouldPromptMcpApproval({
          alreadyResolved: mcpApprovalResolvedRef.current,
          pendingCount: pendingMcp.length,
          isTty,
          hostLaunch,
        })
      ) {
        mcpApprovalResolvedRef.current = true;
        setState(prev => ({
          ...prev,
          mcpApprovalPrompt: {
            projectRoot: state.configStore.getProjectRealPath() ?? process.cwd(),
            servers: pendingMcp,
          },
          config,
        }));
        return;
      }
      if (!mcpApprovalResolvedRef.current) state.configStore.warnPendingMcpApprovals();

      // Load additional directories from config and --add-dir flag
      const configDirs = await state.configStore.getAdditionalDirectories();
      const flagDirs = process.env.B4M_ADDITIONAL_DIRS ? JSON.parse(process.env.B4M_ADDITIONAL_DIRS) : [];
      const additionalDirectories = [...new Set([...configDirs, ...flagDirs])]; // Deduplicate

      // Load command history
      const history = await state.commandHistoryStore.load();
      setCommandHistory(history);

      // Load custom commands. Project skills load only for a trusted project
      // root (folder-trust gate); this must be set before loadCommands().
      state.customCommandStore.setProjectTrusted(state.configStore.isProjectTrusted());
      try {
        await state.customCommandStore.loadCommands();
      } catch (error) {
        console.warn('Failed to load custom commands:', error instanceof Error ? error.message : String(error));
      }

      // Validate authentication tokens on startup - auto-trigger login if needed
      const authTokens = await state.configStore.getAuthTokens();

      // A signed-in install predating the marker has already chosen a backend.
      if (authTokens && !config.apiConfig?.endpointChosen) await state.configStore.markEndpointChosen();

      const signIn = await checkSavedSignIn(state.configStore, rejected =>
        new ApiClient(requireApiUrl(config.apiConfig), state.configStore).refreshSession(rejected)
      );

      // Token getter for the feature-event WebSocket auth
      const tokenGetter = async (): Promise<string | null> => {
        const tokens = await state.configStore.getAuthTokens();
        return tokens?.accessToken ?? null;
      };

      // Build the LLM backend: HTTP+SSE completions, optional Ollama
      // multiplexing, and the resolved default model. `wsManager` comes back
      // non-null only when a WS-consuming feature (Tavern) is enabled; it
      // carries feature events, never completions (see buildLlmBackend).
      // Saved model servers other than the default model's join the /model picker as they answer.
      const liveModels: { current: ModelInfo[] | null } = { current: null };
      // A server that answers after a later init (e.g. /login from a signed-out session) must not
      // overwrite that init's model list.
      const generation = ++initGenerationRef.current;
      useCliStore.getState().setPeerTurnActive(false);
      const sessionEnded = () => generation !== initGenerationRef.current;
      const backendInput = {
        config,
        tokenGetter,
        startupLog,
        detectOllama: true,
        getSessionId: () => useCliStore.getState().session?.id,
        onModelsAdded: (next: ModelInfo[]) => {
          if (generation !== initGenerationRef.current) return;
          liveModels.current = next;
          setState((prev: CliState) => ({ ...prev, availableModels: next }));
        },
      };

      // Signed out, chat runs on local models with no Bike4Mind traffic; only when none can chat does the
      // sign-in flow below take over.
      let signedOutBackend: BuildLlmBackendResult | null = null;
      let noLocalModelsReason: string | null = null;
      const signedOutClient = signIn.status === 'signed-in' ? null : ApiClient.whileSignedOut(state.configStore);
      if (signedOutClient) {
        try {
          signedOutBackend = await buildLlmBackend({ ...backendInput, apiClient: signedOutClient });
        } catch (error) {
          // Any failure here still leaves signing in, as before this mode existed.
          noLocalModelsReason = error instanceof NoLocalModelsError ? error.reason : extractErrorMessage(error);
        }
      }

      let apiClient: ApiClient;
      let backend: BuildLlmBackendResult;
      const mode = startupMode(signIn, signedOutBackend !== null);
      if (mode === 'signed-in' && signIn.status === 'signed-in') {
        const expiresAt = new Date(signIn.tokens.expiresAt);
        const daysUntilExpiry = Math.floor((expiresAt.getTime() - Date.now()) / (1000 * 60 * 60 * 24));
        startupLog.push(
          `\u{2705} Authenticated (expires in ${daysUntilExpiry} day${daysUntilExpiry !== 1 ? 's' : ''})`
        );

        // Create API client for server-side LLM calls. A signed-in install has a
        // configured endpoint; requireApiUrl fails loud if not.
        const apiBaseURL = requireApiUrl(config.apiConfig);
        const envName = getEnvironmentName(config.apiConfig);

        // Always surface the active API environment so it's obvious which
        // backend (Production / Local Dev / Self-Hosted) the session is talking to.
        startupLog.unshift(`\u{1f30d} API Environment: ${envName} (${apiBaseURL})`);

        apiClient = new ApiClient(apiBaseURL, state.configStore);

        // Layer B4M-web skills on top of the local skill files already loaded
        // above. Local files keep precedence - `mergeRemoteCommands()` only
        // inserts remote entries whose names aren't already taken. Skipped when
        // the user opts out via the `--no-remote-skills` flag or the
        // `preferences.enableRemoteSkills: false` config option.
        const remoteSkillsEnabled =
          process.env.B4M_NO_REMOTE_SKILLS !== '1' && config.preferences.enableRemoteSkills !== false;
        if (remoteSkillsEnabled) {
          try {
            state.customCommandStore.setRemoteSource(new RemoteSkillSource(apiClient));
            await state.customCommandStore.mergeRemoteCommands();
            const remoteCount = state.customCommandStore.getCommandsBySource('remote').length;
            if (remoteCount > 0) {
              startupLog.push(
                `\u{2601}\u{fe0f}  Synced ${remoteCount} skill${remoteCount === 1 ? '' : 's'} from B4M web`
              );
            }
          } catch (error) {
            // Remote skill sync is a productivity boost, not a critical path -
            // a fetch failure here must never block startup.
            console.warn('Failed to sync remote skills:', error instanceof Error ? error.message : String(error));
          }
        }

        backend = await buildLlmBackend({ ...backendInput, apiClient });
      } else if (mode === 'local' && signedOutClient && signedOutBackend) {
        apiClient = signedOutClient;
        backend = signedOutBackend;
        if (signIn.status === 'expired') startupLog.unshift(SIGN_IN_EXPIRED);
        if (signIn.status === 'unchecked') startupLog.unshift(signInUncheckedMessage(signIn.reason));
        startupLog.unshift(SIGNED_OUT_BANNER);
        if (config.features?.tavern || config.features?.hearth) {
          startupLog.push('Tavern and Hearth are Bike4Mind cloud features; they stay off while signed out.');
        }
      } else {
        if (noLocalModelsReason) console.log(`\n${noLocalModelsReason}\n`);
        // The login flow needs an endpoint: let the user pick one on a fresh install or when
        // none resolves (an unbranded fork), instead of dead-ending on an empty URL.
        const endpoint = resolveApiEndpoint(config.apiConfig);
        if (
          signInStart({
            endpoint,
            endpointChosen: !!config.apiConfig?.endpointChosen,
            hasAuthTokens: !!authTokens,
          }) === 'endpoint-picker'
        ) {
          setState(prev => ({ ...prev, showEnvironmentPicker: true, config }));
          return;
        }

        if (signIn.status === 'expired') {
          // Returning user with expired token - auto-trigger re-authentication
          console.log("\n🔐 Your session has expired. Let's re-authenticate.\n");
        } else if (signIn.status === 'unchecked') {
          console.log(`\n${signInUncheckedLoginMessage(signIn.reason)}\n`);
        } else {
          // Signed out with nothing local to chat with - auto-trigger login flow
          console.log('\n\u{1f510} Welcome to B4M CLI! Sign in to use Bike4Mind cloud models.\n');
        }

        // Make the target backend obvious before login - especially the
        // source-mode default, which would otherwise silently point contributors
        // at localhost when they might have expected production.
        if (endpoint.status === 'configured' && endpoint.source === 'dev-default') {
          console.log(
            `🔧 No endpoint configured; defaulting to the local dev server (${endpoint.url}).\n` +
              '   Use `b4m --prod` or `b4m --api-url <url>` to target a different backend.\n'
          );
        }

        setState(prev => ({ ...prev, showLoginFlow: true, config }));
        return;
      }

      const { llm, wsManager, models, modelInfo, detectedOllama } = backend;
      detectedOllamaRef.current = detectedOllama;

      // Create new session with the ACTUAL model being used.
      // Host board-pane session pinning (claude-compat): --resume reopens an
      // existing conversation by uuid; --session-id pins a FRESH session to a fixed
      // uuid (so a later --resume finds it). Stage launches set neither -> random uuid.
      const pinnedSessionId = process.env.B4M_SESSION_ID;
      const resumeSessionId = process.env.B4M_RESUME_ID;
      // Both become filesystem path components (session store, debug logs);
      // reject anything outside the strict charset before use (see validateSessionId).
      if (pinnedSessionId && !isValidSessionId(pinnedSessionId)) {
        console.error(`Invalid session id (--session-id / B4M_SESSION_ID): must match ${SESSION_ID_PATTERN.source}`);
        process.exit(1);
      }
      if (resumeSessionId && !isValidSessionId(resumeSessionId)) {
        console.error(`Invalid session id (--resume / B4M_RESUME_ID): must match ${SESSION_ID_PATTERN.source}`);
        process.exit(1);
      }
      let newSession: Session;
      if (resumeSessionId) {
        const resumed = await state.sessionStore.load(resumeSessionId);
        if (!resumed) {
          // Exact string the host matches to auto-heal a bricked pane.
          console.error(`No conversation found with session ID ${resumeSessionId}`);
          process.exit(1);
        }
        newSession = resumed;
      } else {
        newSession = {
          id: pinnedSessionId || crypto.randomUUID(),
          name: `Session ${new Date().toLocaleString()}`,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          model: modelInfo.id, // Use actual model, not config.defaultModel
          messages: [],
          metadata: {
            totalTokens: 0,
            totalCost: 0,
            toolCallCount: 0,
          },
        };
      }

      // Initialize debug logger with session ID
      await logger.initialize(newSession.id);

      // Enable verbose logging if B4M_VERBOSE env var is set
      logger.setVerbose(process.env.B4M_VERBOSE === '1');

      logger.debug('=== Session Configuration Complete ===');

      // Cleanup old debug logs (async, don't await)
      logger.cleanupOldLogs().catch(() => {
        // Silent fail
      });

      // Create silent logger to prevent backend logs from causing Ink re-renders
      const silentLogger = {
        log: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
        debug: () => {},
      };

      // Initialize permission manager with trusted tools and denied tools from config
      const permissionManager = new PermissionManager(
        state.toolCatalog,
        config.trustedTools || [],
        config.tools.disabled || [] // denied tools from project config
      );

      // Initialize the sandbox orchestrator for OS-level filesystem isolation.
      // checkpointStore is created here in the shell (it's also needed by the
      // CLI tools and the subagent orchestrator); buildSandbox runs its .init()
      // in parallel with the sandbox runtime creation.
      const checkpointProjectDir = state.configStore.getProjectConfigDir() || process.cwd();
      const checkpointStore = new CheckpointStore(checkpointProjectDir);
      const { sandboxOrchestrator } = await buildSandbox({
        config,
        sessionId: newSession.id,
        permissionManager,
        checkpointStore,
      });

      // Create permission prompt function (queue-based for concurrent agent support)
      let permissionPromptCounter = 0;
      const promptFn = (
        toolName: string,
        args: unknown,
        preview?: string,
        kind?: PermissionPromptKind,
        options?: PermissionPromptOptions
      ) => {
        return new Promise<{ action: PermissionResponse }>(resolve => {
          if (sessionEnded()) {
            resolve({ action: 'deny' });
            return;
          }
          // Process-hook (host action_required signal): an interactive permission
          // prompt is now blocking - fire Notification/permission_prompt (writes sentinel).
          void getProcessHooks()?.fireNotificationPermissionPrompt(toolName);
          const canBeTrusted = permissionManager.canBeTrusted(toolName);
          const id = `perm-${generation}-${++permissionPromptCounter}`;
          const sessionScope = options?.sessionScope;
          const prompt = { id, toolName, args, preview, canBeTrusted, sessionScope, kind, resolve };
          setState(prev => ({
            ...prev,
            permissionManager,
          }));
          enqueuePermissionPrompt(prompt);
          // Tavern: surface the prompt as a permission_request row + flip the
          // sprite to awaiting_permission so the chime/toast/tab-badge fire.
          // The `id` is reused as `requestId` so a tavern Allow/Deny round-trips
          // back through `onResolvePermission` and finds this prompt.
          // Cap to the schema's 4000-char limit (`permission_request.input` in
          // common/schemas/actions.ts) - long diff previews would otherwise
          // fail Zod parsing on the server and the event would be dropped.
          let summary: string | undefined;
          if (preview) {
            summary = preview.slice(0, 4000);
          } else {
            try {
              summary = JSON.stringify(args).slice(0, 4000);
            } catch {
              summary = undefined;
            }
          }
          void bridgePresence.emitEvent({
            type: 'permission_request',
            requestId: id,
            toolName,
            input: summary,
          });
          void bridgePresence.emitEvent({
            type: 'status',
            status: 'awaiting_permission',
            text: `${toolName} permission requested`.slice(0, 240),
          });
        });
      };

      // Create user question function (queue-based, mirrors promptFn pattern)
      let userQuestionCounter = 0;
      const userQuestionFn = (payload: UserQuestionPayload) => {
        return new Promise<UserQuestionResponse>(resolve => {
          if (sessionEnded()) {
            resolve({ answers: [] });
            return;
          }
          const id = `uq-${generation}-${++userQuestionCounter}`;
          enqueueUserQuestionPrompt({ id, payload, resolve });
          // Tavern: user-question payloads are richer than Allow/Deny so the
          // modal can't render an inline resolver yet - but the awaiting_input
          // status still drives the chime/toast/tab-badge so the user knows to
          // come back to the terminal.
          void bridgePresence.emitEvent({
            type: 'status',
            status: 'awaiting_input',
            text: summarizeUserQuestion(payload),
          });
        });
      };

      // Create review gate function (queue-based, mirrors promptFn pattern).
      // Pauses execution until the user explicitly approves or rejects.
      const reviewGateFn = (params: {
        id: string;
        description: string;
        options?: string[];
        recommendation?: string;
      }) => {
        return new Promise<{ decision: 'approved' | 'rejected'; note?: string }>(resolve => {
          if (sessionEnded()) {
            resolve({ decision: 'rejected', note: 'The session that asked for this review has ended.' });
            return;
          }
          enqueueReviewGatePrompt({
            id: params.id,
            description: params.description,
            options: params.options,
            recommendation: params.recommendation,
            resolve,
          });
          void bridgePresence.emitEvent({
            type: 'status',
            status: 'awaiting_input',
            text: `Review gate: ${params.description}`.slice(0, 240),
          });
        });
      };

      // Per-agent state shared with the tool wrappers
      const agentContext: AgentContext = {
        currentAgent: null,
        onFileChanged: filePath => postEditDiagnosticsRef.current.enqueue(filePath),
      };

      // Build CLI tools, MCP/agent/context stores, the subagent orchestrator,
      // and the background-agent manager. Background-agent status callbacks are
      // wired to Zustand here (kept out of the pure module).
      const {
        mcpManager,
        agentStore,
        contextResult,
        mcpTools,
        loadedB4mTools,
        deferredB4mTools,
        orchestrator,
        backgroundManager,
        historyStore,
      } = await buildSupportingStores({
        config,
        llm,
        modelId: modelInfo.id,
        permissionManager,
        apiClient,
        configStore: state.configStore,
        customCommandStore: state.customCommandStore,
        checkpointStore,
        sandboxOrchestrator,
        additionalDirectories,
        agentContext,
        promptFn,
        userQuestionFn,
        startupLog,
        silentLogger,
        isCancelled: sessionEnded,
        ...sessionBackgroundCallbacks(() => !sessionEnded()),
      });

      // Create agent_delegate tool (with background support)
      const agentDelegateTool = createAgentDelegateTool(orchestrator, agentStore, newSession.id, backgroundManager);

      // Create create_dynamic_agent tool (experimental, gated by config flag)
      const dynamicAgentTool =
        config.preferences.enableDynamicAgentCreation === true
          ? createDynamicAgentTool(orchestrator, newSession.id, backgroundManager)
          : null;

      // Create background agent control tools
      const backgroundTools = createBackgroundAgentTools(backgroundManager);

      // Create resume_agent tool (orchestrator-only; continues a prior session)
      const resumeAgentTool = createResumeAgentTool(orchestrator, historyStore, backgroundManager);

      // Holder so the tool_search closure can resolve to the agent's live
      // context.tools array (assigned below after the agent is constructed).
      // Pushing into context.tools makes newly-loaded schemas callable in
      // the next ReAct iteration - see b4m-core/agents/src/ReActAgent.ts:202.
      const agentToolsRef: { current: ICompletionOptionTools[] | null } = { current: null };
      const { llm: toolSearchLlm, toolSearchTool } = buildToolSearch({
        llm,
        models,
        registry: deferredToolRegistry,
        logger,
        agentToolsRef,
      });

      // Wrap with FallbackLlmBackend if fallback models are configured
      const llmWithFallback =
        config.fallbackModels && config.fallbackModels.length > 0
          ? new FallbackLlmBackend(toolSearchLlm, config.fallbackModels, (fromModel, toModel, error) => {
              logger.warn(`⚠️  Model "${fromModel}" failed (${error.message}) — falling back to "${toModel}"`);
            })
          : toolSearchLlm;

      // Wrap LLM for main agent: injects background agent notifications before each call
      const notifyingLlm = new NotifyingLlmBackend(llmWithFallback, backgroundManager);

      // Create write_todos tool for task tracking
      const todoStore = todoStoreRef.current;
      resetTodoStore(todoStore);
      const writeTodosTool = createWriteTodosTool(todoStore);

      // Create durable workflow tools (Q-inspired agentic patterns)
      const decisionLogTool = createDecisionLogTool(decisionStoreRef.current);
      const blockerTools = createBlockerTools(blockerStoreRef.current);
      const reviewGateTool = createReviewGateTool(reviewGateStoreRef.current, reviewGateFn);

      // Initialize workflow stores from resumed session if available
      if (newSession.metadata.workflow) {
        decisionStoreRef.current.decisions = [...newSession.metadata.workflow.decisions];
        blockerStoreRef.current.blockers = [...newSession.metadata.workflow.blockers];
        reviewGateStoreRef.current.reviewGates = [...(newSession.metadata.workflow.reviewGates ?? [])];
      } else {
        decisionStoreRef.current.decisions = [];
        blockerStoreRef.current.blockers = [];
        reviewGateStoreRef.current.reviewGates = [];
      }

      // Deps for routing the CLI-built tools through the ONE permission wrapper,
      // exactly like the B4M and MCP tools. `additionalDirectories` is the same live
      // allow-list reference threaded into generateCliTools, so runtime grants apply here too.
      const cliWrapDeps: WrapToolDeps = {
        permissionManager,
        showPermissionPrompt: promptFn,
        agentContext,
        configStore: state.configStore,
        apiClient,
        sandboxOrchestrator: sandboxOrchestrator ?? undefined,
        allowedDirectories: additionalDirectories,
        isCancelled: sessionEnded,
      };

      // Create skill tool for AI-driven skill invocation (unless disabled)
      const enableSkillTool = config.preferences.enableSkillTool !== false;
      const skillTool = enableSkillTool
        ? createSkillTool({
            customCommandStore: state.customCommandStore,
            subagentOrchestrator: orchestrator,
            sessionId: newSession.id,
            // Gate skill lifecycle hook shell commands through permission.
            permission: { permissionManager, promptFn, isCancelled: sessionEnded },
            // Confine skill @file refs to the workspace (plus granted dirs).
            allowedDirectories: additionalDirectories,
          })
        : null;

      // Persistent work tracking - outlives the session, unlike write_todos.
      // Off by default: six tool schemas in every completion is a real cost for
      // users who never touch the persistent store.
      const workItemTools =
        config.preferences.enableWorkItemTools && !apiClient.signedOut
          ? createWorkItemTools(new WorkItemsClient(apiClient))
          : [];

      const peerTools = wrapTools(
        createPeerTools(
          () => peerServiceRef.current,
          async (target, text) => {
            const response = await reviewGateFn({
              id: crypto.randomUUID(),
              description: `Send this peer message to ${JSON.stringify(target)}? It may start model usage in the recipient.\n${JSON.stringify(text)}`,
            });
            return response.decision === 'approved';
          }
        ),
        cliWrapDeps
      );

      // Combine the CLI-specific tools (B4M and MCP tools arrive already wrapped).
      // Assembled before the feature registry so their names can be reserved against
      // plugin tool-name collisions (a duplicate tool name would 400 every completion).
      const cliTools = buildCliToolList(
        {
          toolSearchTool,
          agentDelegateTool,
          backgroundTools,
          resumeAgentTool,
          writeTodosTool,
          decisionLogTool,
          blockerTools,
          reviewGateTool,
          findDefinitionTool: createFindDefinitionTool(additionalDirectories),
          getFileStructureTool: createGetFileStructureTool(additionalDirectories),
          workItemTools,
          skillTool,
          dynamicAgentTool,
          coordinateTaskTool:
            config.preferences.enableCoordinatorMode === true
              ? createCoordinateTaskTool(orchestrator, agentStore, newSession.id)
              : null,
        },
        cliWrapDeps
      );

      // Build the feature registry: config-gated built-ins plus any enabled
      // external plugins (discovered once here; installs need a restart).
      const pluginDescriptors = await new PluginStore().discover();
      const {
        registry: featureRegistry,
        loaded: loadedPlugins,
        skipped: skippedPlugins,
      } = await buildFeatureRegistry({
        builtins: createBuiltinModules(config, apiClient),
        descriptors: pluginDescriptors,
        config,
        logger,
        // 'tool_search' is fixed-named; cliTools carries it when deferred schemas exist,
        // but reserve the name unconditionally so a plugin can never claim it.
        reservedToolNames: [
          ...[...loadedB4mTools, ...cliTools].map(t => t.toolSchema.name),
          ...deferredToolRegistry.getDirectoryNames(),
          'tool_search',
          ...PEER_TOOL_NAMES,
        ],
      });

      // Feed the live plugin command names into the custom-command load gate, then
      // drop any project command that loaded (pre-registry, above) under a name a
      // runtime plugin command now owns - so load, display, and dispatch all share
      // one reserved-name source.
      rewireReservedNames(state, featureRegistry);

      // Register feature module WS handlers
      if (wsManager && featureRegistry.hasModules) {
        featureRegistry.registerAllWsHandlers(wsManager);
      }

      const featureTools = gateFeatureTools(featureRegistry, cliWrapDeps);
      const allTools = [...loadedB4mTools, ...cliTools, ...featureTools];

      startupLog.push(`📂 Working directory: ${process.cwd()}`);
      if (additionalDirectories.length > 0) {
        startupLog.push(`📁 Additional directories: ${additionalDirectories.length}`);
      }
      if (skillTool) {
        const skillCount = state.customCommandStore.getCommandCount();
        if (skillCount > 0) {
          startupLog.push(`🛠️ Skill tool enabled (${skillCount} skills available)`);
        }
      }
      if (dynamicAgentTool) {
        startupLog.push(`🧪 Dynamic agent creation enabled (experimental)`);
      }
      if (featureRegistry.hasModules) {
        const moduleNames = featureRegistry.getModuleNames().join(', ');
        startupLog.push(`🏰 Feature modules: ${moduleNames} (${featureTools.length} tools)`);
      }
      if (loadedPlugins.length > 0) {
        startupLog.push(`🔌 Plugins loaded: ${loadedPlugins.join(', ')}`);
      }
      if (skippedPlugins.length > 0) {
        startupLog.push(`⚠️ Plugins skipped: ${skippedPlugins.map(s => s.name).join(', ')} (see debug log)`);
      }
      logger.debug(
        `Total tools available to agent: ${allTools.length} (${loadedB4mTools.length} B4M loaded + ${cliTools.length} CLI + ${featureTools.length} feature, ${deferredB4mTools.length} B4M + ${mcpTools.length} MCP deferred)`
      );

      if (contextResult.globalContext) {
        startupLog.push(`📄 Global context: ${contextResult.globalContext.filename}`);
      }
      if (contextResult.projectContext) {
        startupLog.push(`📄 Project context: ${contextResult.projectContext.filename}`);
      }
      for (const error of contextResult.errors) {
        startupLog.push(`⚠️  Context file error: ${error}`);
      }

      // Construct the main ReAct agent (system prompt selected by config
      // variant, tool_search wired to its live tools array). The interaction-mode
      // subscription stays in the shell below and uses the returned closure.
      const { agent, buildPromptForMode } = buildAgent({
        config,
        modelId: modelInfo.id,
        notifyingLlm,
        allTools,
        agentContext,
        agentToolsRef,
        silentLogger,
        sessionId: newSession.id,
        initialInteractionMode: useCliStore.getState().interactionMode,
        contextContent: contextResult.mergedContent,
        agentStore,
        customCommandStore: state.customCommandStore,
        enableSkillTool,
        additionalDirectories,
        featureModulePrompts: featureRegistry.getSystemPromptSections(),
      });
      peerToolsBindingRef.current = enabled => {
        syncPeerTools(agent, peerTools, enabled && !sessionEnded());
        agentToolsRef.current = agent.getTools();
      };

      // Hot-swap the system prompt when the user cycles into/out of plan mode (Shift+Tab).
      // The subscription self-cancels when the agent is replaced (e.g., on session reset).
      let lastInteractionMode = useCliStore.getState().interactionMode;
      useCliStore.subscribe(s => {
        if (s.interactionMode === lastInteractionMode) return;
        lastInteractionMode = s.interactionMode;
        if (agentContext.currentAgent !== agent) return;
        agent.setSystemPrompt(buildPromptForMode(s.interactionMode));
      });

      // Wire the agent's step events to the UI store and tavern transcript,
      // and mirror them onto delegated subagents via the orchestrator callbacks.
      wireAgentEvents({ agent, orchestrator, isCurrent: () => !sessionEnded() });

      setState((prev: CliState) => ({
        ...prev,
        agent,
        mcpManager,
        permissionManager,
        config, // Store config for synchronous access
        availableModels: liveModels.current ?? models, // Store models for ConfigEditor
        orchestrator, // Store orchestrator for step handler updates
        agentStore, // Store agent store for agent management commands
        contextContent: contextResult.mergedContent, // Store raw context for compact instructions
        backgroundManager, // Store for grouped notification turn tracking
        sandboxOrchestrator, // Store sandbox orchestrator for /sandbox commands
        wsManager, // Feature-event socket (null unless a WS-consuming feature is on)
        checkpointStore, // File change checkpointing for undo/restore
        additionalDirectories, // Store additional directories for file access
        featureRegistry, // Feature module registry for opt-in modules
        featureToolWrapDeps: cliWrapDeps,
        featureToolNames: new Set(featureTools.map(tool => tool.toolSchema.name)),
        pluginDescriptors, // Reused by /config hot-reload and the config editor
        signedOutLocal: apiClient.signedOut,
      }));

      // Sync initial session with Zustand store
      setStoreSession(newSession);

      // Render banner with startup messages on the right
      renderBanner(startupLog);

      setIsInitialized(true);
      console.log('');
    } catch (error) {
      console.error('Initialization error:', error);
      setInitError(error instanceof Error ? error.message : 'Unknown error');
    }
  }, [
    state.configStore,
    setCommandHistory,
    setIsInitialized,
    setInitError,
    enqueuePermissionPrompt,
    setStoreSession,
    setState,
  ]);

  // Initialize CLI on mount
  useEffect(() => {
    init();
  }, [init]);

  // peon-ping: emit lifecycle pings (turn complete / needs-attention) so the
  // user hears a voice line when the agent finishes or blocks on a prompt.
  // Auto-detects peon-ping on disk; no-op when it isn't installed.
  useEffect(() => {
    const unsubscribe = startPeonNotifier();
    return () => {
      unsubscribe();
      emitPeonSessionEnd();
    };
  }, []);

  // Refs so `bridgePresence` callbacks can reach the latest handleMessage /
  // abort controller without tearing down the loopback WS on every render.
  const handleMessageRef = useRef<((msg: string) => void | Promise<void>) | null>(null);
  const abortControllerRef = useRef<AbortController | null>(state.abortController);
  abortControllerRef.current = state.abortController;

  // Auto-fire turn 1 (claude positional-prompt parity): once init completes and
  // handleMessage is wired, submit B4M_INITIAL_PROMPT exactly once. Deferred a tick
  // so the agent is in state and the ref is current; the prompt then flows through
  // the normal handleMessage path (seeds AND submits, stays interactive).
  const autoFiredRef = useRef(false);
  useEffect(() => {
    if (!isInitialized || autoFiredRef.current) return;
    const initialPrompt = process.env.B4M_INITIAL_PROMPT;
    if (!initialPrompt) return;
    autoFiredRef.current = true;
    setImmediate(() => {
      void handleMessageRef.current?.(initialPrompt);
    });
  }, [isInitialized]);

  // Recompute the tavern sprite status from whatever prompts are still queued.
  // Used after dequeueing a permission/user-question prompt so a second queued
  // prompt keeps the sprite in its awaiting state instead of briefly flipping
  // to `running`. Hoisted out of the render-tree callbacks so both the local
  // Ink response handlers and the tavern `onResolvePermission` can share it.
  const emitNextAwaitingStatus = () => {
    const s = useCliStore.getState();
    if (s.permissionPrompt) {
      void bridgePresence.emitEvent({
        type: 'status',
        status: 'awaiting_permission',
        text: `${s.permissionPrompt.toolName} permission requested`.slice(0, 240),
      });
      return;
    }
    if (s.userQuestionPrompt) {
      void bridgePresence.emitEvent({
        type: 'status',
        status: 'awaiting_input',
        text: summarizeUserQuestion(s.userQuestionPrompt.payload),
      });
      return;
    }
    if (s.reviewGatePrompt) {
      void bridgePresence.emitEvent({
        type: 'status',
        status: 'awaiting_input',
        text: `Review gate: ${s.reviewGatePrompt.description}`.slice(0, 240),
      });
      return;
    }
    // No more queued prompts. Skip the `running` emit if the agent loop is
    // winding down (deny, abort, or tool error) - its `finally` will emit
    // `idle` shortly, and emitting `running` here causes a brief
    // awaiting -> running -> idle flicker in the tavern sprite.
    const abort = abortControllerRef.current;
    if (!abort || abort.signal.aborted) return;
    void bridgePresence.emitEvent({ type: 'status', status: 'running' });
  };

  // Tavern presence: when cc-bridge is running on this machine, announce
  // this CLI session over loopback so a sprite appears in the tavern
  // (D14 - bridge is the sole tavern gateway). Fail-closed: absent bridge =
  // quiet background retry; a foreign/undeterminable port owner never gets the
  // secret (see BridgePresence).
  //
  // Gated on the `features.tavern` toggle: with Tavern off we never probe the
  // bridge, so a stale `~/.b4m/cc-bridge.json` (left over from a past session
  // where the bridge ran) can't drive the announce-retry loop and spam
  // "[tavern] bridge announce failed" when the bridge process is down.
  const tavernPresenceEnabled = (state.config?.features?.tavern ?? false) && !state.signedOutLocal;
  useEffect(() => {
    if (!isInitialized) return;
    if (!tavernPresenceEnabled) {
      // Feature off (or just toggled off at runtime): tear down any active
      // presence and stop the retry/reconnect loops. No-op if never started.
      void bridgePresence.stop('tavern_disabled');
      return;
    }
    let cancelled = false;
    bridgePresence.setCallbacks({
      onSendPrompt: text => handleMessageRef.current?.(text),
      onAbort: () => abortControllerRef.current?.abort(),
      // Tavern modal Allow/Deny -> look up the prompt by `requestId` (the
      // `perm-N` id we coined at enqueue) and resolve it. Maps `allow=true`
      // to `'allow-once'` (no persistent trust granted from the tavern path)
      // and `allow=false` to `'deny'`. If the local Ink UI already answered,
      // `resolvePermissionPromptById` returns false and we no-op.
      onResolvePermission: (requestId, allow) => {
        const action: PermissionResponse = allow ? 'allow-once' : 'deny';
        const resolved = useCliStore.getState().resolvePermissionPromptById(requestId, action);
        if (!resolved) return;
        void bridgePresence.emitEvent({
          type: 'permission_resolved',
          requestId,
          allow,
          resolvedBy: 'user',
        });
        emitNextAwaitingStatus();
      },
    });
    void bridgePresence
      .start({ workspacePath: process.cwd() })
      .then(live => {
        if (cancelled) return;
        if (live) logger.debug('[tavern] presence active');
      })
      .catch(err => logger.debug(`[tavern] start threw: ${(err as Error).message}`));
    return () => {
      cancelled = true;
    };
  }, [isInitialized, tavernPresenceEnabled]);

  /**
   * Handle custom command execution with proper display
   * Shows concise user message but sends full template to agent
   */
  const handleCustomCommandMessage = async (
    fullTemplate: string,
    displayMessage: string,
    sessionClaim: IdleSessionClaim
  ) => {
    sessionClaim.assertHeld();
    const session = useCliStore.getState().session;
    if (!state.agent || !session) {
      console.error('❌ CLI failed to initialize. Try restarting b4m.\n');
      return;
    }
    const generation = initGenerationRef.current;
    // A sign-in restart replaced the session: nothing this command produces after that belongs in the new one.
    const replaced = () => initGenerationRef.current !== generation;

    // Custom dispatch owns the same claim across expansion, model override and this turn.
    useCliStore.getState().setIsThinking(true);

    // Create abort controller for this operation
    const abortController = new AbortController();
    setState(prev => ({ ...prev, abortController }));

    // Track steps locally for this message
    const currentSteps: any[] = [];

    // Subscribe to agent events for real-time step display
    const stepHandler = (step: any) => {
      currentSteps.push(step);
      const currentSession = useCliStore.getState().session;
      if (currentSession && !replaced()) {
        const messages = [...currentSession.messages];
        const lastMessage = messages[messages.length - 1];
        if (lastMessage && lastMessage.role === 'assistant') {
          messages[messages.length - 1] = {
            ...lastMessage,
            metadata: {
              ...lastMessage.metadata,
              steps: [...currentSteps],
            },
          };
          setStoreSession({
            ...currentSession,
            messages,
          });
        }
      }
    };

    state.agent.on('thought', stepHandler);
    state.agent.on('action', stepHandler);

    try {
      // Check if message contains images
      let messageContent: any = fullTemplate;
      const userMessageContent = displayMessage; // Show concise message to user

      if (state.messageBuilder && state.messageBuilder.hasImages(fullTemplate)) {
        const { message: multimodalMessage } = await state.messageBuilder.buildMessage(fullTemplate);
        messageContent = multimodalMessage.content;
      }

      // Create user message with concise display
      const userMessage: Message = {
        id: crypto.randomUUID(),
        role: 'user',
        content: userMessageContent,
        timestamp: new Date().toISOString(),
      };

      // Create a pending assistant message
      const pendingAssistantMessage: Message = {
        id: crypto.randomUUID(),
        role: 'assistant',
        content: PENDING_ASSISTANT_CONTENT,
        timestamp: new Date().toISOString(),
        metadata: {
          steps: [],
        },
      };

      if (replaced()) return;
      // Add both messages immediately
      const sessionWithMessages: Session = {
        ...session,
        messages: [...session.messages, userMessage, pendingAssistantMessage],
        updatedAt: new Date().toISOString(),
      };
      setStoreSession(sessionWithMessages);

      // Build conversation history through the one owner of turn assembly:
      // token-aware windowing + lossless mapping, replacing the old slice(-20).
      const contextWindow = getTokenCounter().getContextWindow(session.model, state.availableModels);
      const previousMessages = ConversationContext.fromSession(session).buildPreviousMessages(messageContent, {
        model: session.model,
        contextWindow,
      });

      // Run agent with FULL template (not the display message)
      const cliConfig = await state.configStore.get();

      // Set turn ID for grouped background agent notifications
      const turnId = `turn-${randomBytes(4).toString('hex')}`;
      state.backgroundManager?.setCurrentTurn(turnId);

      // Quest review gates are enforced via system prompt instructions (tavern tools).
      // The agent reads the plan, sees reviewGate: true with pending status, and stops
      // voluntarily to ask the user. This is preferred over confidenceGate for CLI because
      // the user is present and the agent can explain why it's pausing.
      // See: TavernModule.getSystemPromptSection() for the review gate instructions.
      let result;
      try {
        peerServiceRef.current?.resetSendBudget();
        result = await state.agent.run(messageContent, {
          previousMessages: previousMessages.length > 0 ? previousMessages : undefined,
          signal: abortController.signal,
          parallelExecution: cliConfig.preferences.enableParallelToolExecution === true,
          isReadOnlyTool: toolName => state.toolCatalog.isReadOnly(toolName),
          // Mid-loop recovery if a provider context-window error interrupts this
          // turn: compact the in-flight history once and retry, instead of
          // failing the turn and losing the user's work.
          onContextLimit: createReactiveCompactionHandler(state.agent, session),
        });
      } finally {
        state.backgroundManager?.setCurrentTurn(null);
      }

      // Check if permission was denied
      const permissionDenied = result.finalAnswer.startsWith('Permission denied for tool');

      if (permissionDenied) {
        console.log('\n⚠️  Action denied by user\n');
      }

      // Count successful tool calls from result.steps
      const successfulToolCalls = result.steps.filter(s => s.type === 'observation').length;

      // Get current session state (may have been updated by stepHandler)
      const currentSession = useCliStore.getState().session;
      if (!currentSession || replaced()) return;

      // Update the pending assistant message with the actual response
      const updatedMessages = [...currentSession.messages];
      const lastMessage = updatedMessages[updatedMessages.length - 1];
      // Lossless tool trace so the next turn can replay tool results, not just
      // the final prose (see ConversationContext).
      const richContent = reconstructTurnBlocks(result.steps, result.finalAnswer);
      updatedMessages[updatedMessages.length - 1] = {
        id: lastMessage.id, // Preserve the original message ID
        role: 'assistant',
        content: result.finalAnswer,
        ...(richContent ? { richContent } : {}),
        timestamp: new Date().toISOString(),
        metadata: {
          steps: result.steps.map(formatStep),
          tokenUsage: {
            prompt: 0,
            completion: 0,
            total: result.completionInfo.totalTokens,
          },
          creditsUsed: result.completionInfo.totalCredits,
          model: session.model,
          permissionDenied,
        },
      };

      // Update session metadata with token counts and tool calls
      const finalSession: Session = {
        ...currentSession,
        messages: updatedMessages,
        updatedAt: new Date().toISOString(),
        metadata: {
          ...currentSession.metadata,
          totalTokens: currentSession.metadata.totalTokens + result.completionInfo.totalTokens,
          totalCredits: (currentSession.metadata.totalCredits || 0) + (result.completionInfo.totalCredits || 0),
          toolCallCount: currentSession.metadata.toolCallCount + successfulToolCalls,
          // Sync durable workflow state from in-memory stores
          workflow:
            buildWorkflowState(
              {
                decisionStore: decisionStoreRef.current,
                blockerStore: blockerStoreRef.current,
                reviewGateStore: reviewGateStoreRef.current,
              },
              currentSession.metadata.workflow?.handoff
            ) ?? currentSession.metadata.workflow,
        },
      };

      setStoreSession(finalSession);

      // Save session after each message
      await state.sessionStore.save(finalSession);

      // Clear usage cache after AI operation
      usageCache = null;

      // Clear thinking state
      useCliStore.getState().setIsThinking(false);
    } catch (error: any) {
      if (!replaced()) useCliStore.getState().setIsThinking(false);

      // Handle abort (user pressed ESC)
      if (error instanceof Error && error.name === 'AbortError') {
        logger.debug('[ABORT] Custom command aborted by user');

        // Update the assistant message with cancellation
        const currentSession = useCliStore.getState().session;
        if (currentSession && !replaced()) {
          const messages = [...currentSession.messages];
          const lastMessage = messages[messages.length - 1];

          if (lastMessage && lastMessage.role === 'assistant') {
            messages[messages.length - 1] = {
              ...lastMessage,
              content: '⚠️ Operation cancelled by user',
              metadata: {
                ...lastMessage.metadata,
                cancelled: true,
              },
            };
          }

          const sessionWithCancel: Session = {
            ...currentSession,
            messages,
            updatedAt: new Date().toISOString(),
          };

          setStoreSession(sessionWithCancel);
          await state.sessionStore.save(sessionWithCancel);
        }
        return;
      }

      // Handle permission denied
      if (error?.message?.includes('Permission denied')) {
        console.log('\n⚠️  Action blocked by permission settings');
        const currentSession = useCliStore.getState().session;
        if (!currentSession || replaced()) return;

        const sessionWithDenied = { ...currentSession };
        const messages = [...sessionWithDenied.messages];
        const lastMessage = messages[messages.length - 1];

        if (lastMessage && lastMessage.role === 'assistant') {
          messages[messages.length - 1] = {
            ...lastMessage,
            content: error.message,
            metadata: {
              ...lastMessage.metadata,
              permissionDenied: true,
            },
          };
        }

        sessionWithDenied.messages = messages;
        setStoreSession(sessionWithDenied);
        await state.sessionStore.save(sessionWithDenied);
        return;
      }

      console.error('Error executing command:', error);
      console.error(error.stack);

      // Update the assistant message with error
      const currentSession = useCliStore.getState().session;
      if (!currentSession || replaced()) return;

      const sessionWithError = { ...currentSession };
      const messages = [...sessionWithError.messages];
      const lastMessage = messages[messages.length - 1];

      if (lastMessage && lastMessage.role === 'assistant') {
        messages[messages.length - 1] = {
          ...lastMessage,
          content: `❌ Error: ${error.message || 'Unknown error occurred'}`,
        };
      }

      sessionWithError.messages = messages;
      setStoreSession(sessionWithError);
    } finally {
      // Clean up abort controller and event handlers
      setState(prev => (prev.abortController === abortController ? { ...prev, abortController: null } : prev));
      state.agent.off('thought', stepHandler);
      state.agent.off('action', stepHandler);
    }
  };

  // Thin wrapper over the extracted turn lifecycle (session/turnController.ts,
  // issue #228). Builds a React-free TurnContext from the current render state;
  // all turn logic lives in runTurn so it can be tested without mounting Ink.
  const buildTurnContext = (): TurnContext => ({
    peerSessionEpoch: () => peerConversationEpochRef.current,
    onTurnStart: peer => peerServiceRef.current?.resetSendBudget(peer?.messageId),
    agent: state.agent,
    sessionStore: state.sessionStore,
    configStore: state.configStore,
    customCommandStore: state.customCommandStore,
    messageBuilder: state.messageBuilder,
    config: state.config,
    availableModels: state.availableModels,
    agentStore: state.agentStore,
    contextContent: state.contextContent,
    additionalDirectories: state.additionalDirectories,
    featureRegistry: state.featureRegistry,
    backgroundManager: state.backgroundManager,
    toolCatalog: state.toolCatalog,
    todoStore: todoStoreRef.current,
    decisionStore: decisionStoreRef.current,
    blockerStore: blockerStoreRef.current,
    postEditDiagnostics: postEditDiagnosticsRef.current,
    workflowStores: {
      decisionStore: decisionStoreRef.current,
      blockerStore: blockerStoreRef.current,
      reviewGateStore: reviewGateStoreRef.current,
    },
    setAbortController: controller => setState(prev => ({ ...prev, abortController: controller })),
    sessionGeneration: () => initGenerationRef.current,
  });
  peerTurnContextRef.current = buildTurnContext;
  peerReadyRef.current = () => {
    const store = useCliStore.getState();
    return (
      isInitialized &&
      !peerStoppingRef.current &&
      peerGenerationRef.current === initGenerationRef.current &&
      !exitInProgress &&
      peerScopeRef.current === livePeerScopeRef.current &&
      store.interactionMode === 'normal' &&
      !store.turnInFlight &&
      !store.peerTurnActive &&
      store.sessionHolds === 0 &&
      !store.isThinking &&
      !store.inputValue &&
      store.pastedContent === null &&
      store.pendingMessages.length === 0 &&
      store.messageQueue.length === 0 &&
      !store.permissionPrompt &&
      !store.userQuestionPrompt &&
      !store.reviewGatePrompt &&
      !store.exitHandoffPrompt &&
      !store.showConfigEditor &&
      !store.showMcpViewer &&
      !store.exitRequested &&
      !state.trustLocationSelector &&
      !state.folderTrustPrompt &&
      !state.mcpApprovalPrompt &&
      !state.rewindSelector &&
      !state.sessionSelector &&
      !state.showLoginFlow &&
      !state.showEnvironmentPicker &&
      !state.showModelPicker
    );
  };
  const handleMessage = (message: string): Promise<void> => {
    return runTurn(message, buildTurnContext());
  };
  handleMessageRef.current = handleMessage;

  const enablePeers = async (name?: string) => {
    if (!isInitialized || peerStoppingRef.current || !state.config) throw new Error('CLI is not ready.');
    if (useCliStore.getState().peerTurnActive)
      throw new Error('Wait for the active peer turn to finish before enabling a new peer session.');
    if (process.platform === 'win32') throw new Error('Local peer messaging currently supports macOS and Linux.');
    const enrollmentEpoch = peerEnrollmentEpochRef.current + 1;
    await stopPeers();
    if (enrollmentEpoch !== peerEnrollmentEpochRef.current) throw new Error('Peer enrollment was cancelled');
    const session = useCliStore.getState().session;
    if (!session) throw new Error('No active session.');
    const scope = livePeerScopeRef.current;
    const generation = initGenerationRef.current;
    const config = await state.configStore.load();
    const resolvedEndpoint = resolveApiEndpoint(config.apiConfig);
    const { endpoint, userId } = peerAccountScope(
      config,
      resolvedEndpoint.status === 'configured' ? resolvedEndpoint.url : 'local-only',
      state.signedOutLocal
    );
    const identity = await createPeerIdentity({
      cwd: process.cwd(),
      endpoint,
      userId,
      threadId: session.id,
      name,
      grantedDirectories: state.additionalDirectories,
    });
    const assertCurrentEnrollment = () => {
      if (
        enrollmentEpoch !== peerEnrollmentEpochRef.current ||
        scope !== livePeerScopeRef.current ||
        generation !== initGenerationRef.current ||
        useCliStore.getState().session?.id !== session.id
      )
        throw new Error('Session changed or peer enrollment was cancelled; enable peers again.');
    };
    assertCurrentEnrollment();
    const root = await preparePeerRoot(path.join(homedir(), '.bike4mind', 'peers'));
    assertCurrentEnrollment();
    peerScopeRef.current = scope;
    peerGenerationRef.current = generation;
    const service: PeerService = new PeerService({
      root,
      identity,
      canDeliver: () => peerServiceRef.current === service && peerReadyRef.current(),
      deliver: async (text, provenance) => {
        const current = await state.configStore.load();
        const resolved = resolveApiEndpoint(current.apiConfig);
        const account = peerAccountScope(
          current,
          resolved.status === 'configured' ? resolved.url : 'local-only',
          state.signedOutLocal
        );
        if (
          peerServiceRef.current !== service ||
          peerAccountId(account.endpoint, account.userId) !== identity.accountId ||
          useCliStore.getState().session?.id !== identity.threadId ||
          !peerReadyRef.current()
        )
          return { status: 'busy' as const };
        return runPeerTurn(text, provenance, peerTurnContextRef.current());
      },
      notify: text => console.log(`[peers] ${JSON.stringify(text)}`),
      onUnavailable: () => {
        if (peerServiceRef.current === service) {
          peerServiceRef.current = null;
          peerToolsBindingRef.current?.(false);
        }
      },
    });
    peerServiceRef.current = service;
    try {
      await service.start();
      assertCurrentEnrollment();
      if (
        scope !== livePeerScopeRef.current ||
        generation !== initGenerationRef.current ||
        peerServiceRef.current !== service ||
        peerStoppingRef.current
      ) {
        await service.close();
        throw new Error('Session changed while starting peer messaging.');
      }
      console.log(`Peer session: ${identity.id} (${JSON.stringify(identity.name)})`);
      peerToolsBindingRef.current?.(true);
    } catch (error) {
      if (peerServiceRef.current === service) peerServiceRef.current = null;
      await service.close();
      throw error;
    }
  };

  // Builds a React-free SessionLifecycleContext from the current render state
  // (issue #228, phase 3). The create/resume/compact/rewind command handlers are
  // thin wrappers over session/lifecycle.ts; the UI-bound pieces (console.clear,
  // renderBanner, the interactive selectors, rewind prefill) stay in those wrappers.
  const buildLifecycleContext = (): SessionLifecycleContext => ({
    agent: state.agent,
    sessionStore: state.sessionStore,
    checkpointStore: state.checkpointStore,
    defaultModel: state.config?.defaultModel,
    contextContent: state.contextContent,
    decisionStore: decisionStoreRef.current,
    blockerStore: blockerStoreRef.current,
    reviewGateStore: reviewGateStoreRef.current,
    todoStore: todoStoreRef.current,
    onSessionReplaced: () => {
      peerConversationEpochRef.current++;
      if (useCliStore.getState().peerTurnActive) {
        useCliStore.getState().setIsThinking(false);
        abortControllerRef.current?.abort();
        abortControllerRef.current = null;
        setState(prev => ({ ...prev, abortController: null }));
      }
      usageCache = null;
      void stopPeers('the active conversation was replaced.').catch(() => {});
    },
    drainReviewGatePrompt: dequeueReviewGatePrompt,
  });

  /**
   * Handle background agent completion - runs agent to process results silently
   * without adding a user message to the conversation.
   */
  const handleBackgroundCompletion = async () => {
    // Check authentication before allowing any AI operations; a signed-out session only has local models.
    if (!state.signedOutLocal) {
      const authTokens = await state.configStore.getAuthTokens();
      if (!authTokens || new Date(authTokens.expiresAt) <= new Date()) {
        return;
      }
    }

    const idleStore = useCliStore.getState();
    if (idleStore.peerTurnActive || idleStore.turnInFlight || idleStore.isThinking || idleStore.sessionHolds > 0) {
      idleStore.setPendingBackgroundTrigger(true);
      return;
    }

    // Snapshot and hold with no await in between, so nothing appends to the session unseen.
    const session = useCliStore.getState().session;
    if (!state.agent || !session) {
      return;
    }

    // A sign-in restart while this turn runs replaces the session; the turn must then leave the new one alone.
    const startedGeneration = initGenerationRef.current;
    const stillThisSession = () =>
      initGenerationRef.current === startedGeneration && useCliStore.getState().session?.id === session.id;

    const sessionClaim = holdIdleSession();
    if (!sessionClaim) {
      whenTurnIdle(() => useCliStore.getState().setPendingBackgroundTrigger(true));
      return;
    }
    useCliStore.getState().setIsThinking(true);

    // Create abort controller for this operation
    const abortController = new AbortController();
    setState(prev => ({ ...prev, abortController }));

    const pendingId = crypto.randomUUID();
    try {
      // Create a pending assistant message (no user message added to conversation)
      const pendingAssistantMessage: Message = {
        id: pendingId,
        role: 'assistant',
        content: PENDING_ASSISTANT_CONTENT,
        timestamp: new Date().toISOString(),
        metadata: {
          steps: [],
        },
      };

      useCliStore.getState().addPendingMessage(pendingAssistantMessage);

      // Build conversation history through the one owner of turn assembly:
      // token-aware windowing + lossless mapping, replacing the old slice(-20).
      const backgroundPrompt = '[System: Background agents have completed. Review and summarize the results.]';
      const contextWindow = getTokenCounter().getContextWindow(session.model, state.availableModels);
      const previousMessages = ConversationContext.fromSession(session).buildPreviousMessages(backgroundPrompt, {
        model: session.model,
        contextWindow,
      });

      // Run agent with a system prompt to process background results
      // The actual notification will be injected by NotifyingLlmBackend
      const cliConfig = await state.configStore.get();

      peerServiceRef.current?.resetSendBudget();
      const result = await state.agent.run(backgroundPrompt, {
        previousMessages: previousMessages.length > 0 ? previousMessages : undefined,
        signal: abortController.signal,
        parallelExecution: cliConfig.preferences.enableParallelToolExecution === true,
        isReadOnlyTool: toolName => state.toolCatalog.isReadOnly(toolName),
      });

      // Count successful tool calls
      const successfulToolCalls = result.steps.filter(s => s.type === 'observation').length;

      // Get current session state
      const currentSession = useCliStore.getState().session;
      if (!currentSession || !stillThisSession()) return;

      // Create a continuation message (renders without header due to isContinuation flag)
      // This works with Ink's Static component which doesn't re-render existing items
      const richContent = reconstructTurnBlocks(result.steps, result.finalAnswer);
      const continuationMessage: Message = {
        id: crypto.randomUUID(),
        role: 'assistant',
        content: '---\n\n**Background Agent Results:**\n\n' + result.finalAnswer,
        ...(richContent ? { richContent } : {}),
        timestamp: new Date().toISOString(),
        metadata: {
          isContinuation: true, // Flag to skip "Assistant" header in MessageItem
          steps: result.steps.map(formatStep),
          tokenUsage: {
            prompt: 0,
            completion: 0,
            total: result.completionInfo.totalTokens,
          },
          creditsUsed: result.completionInfo.totalCredits,
        },
      };

      const updatedSession: Session = {
        ...currentSession,
        messages: [...currentSession.messages, continuationMessage],
        updatedAt: new Date().toISOString(),
        metadata: {
          ...currentSession.metadata,
          totalTokens: currentSession.metadata.totalTokens + result.completionInfo.totalTokens,
          totalCredits: (currentSession.metadata.totalCredits || 0) + (result.completionInfo.totalCredits || 0),
          toolCallCount: currentSession.metadata.toolCallCount + successfulToolCalls,
        },
      };

      // Remove pending message
      useCliStore.getState().clearPendingMessages();

      // Update session in the store (single source of truth)
      setStoreSession(updatedSession);
      await state.sessionStore.save(updatedSession);
    } catch (error: unknown) {
      if (!stillThisSession()) return;
      useCliStore.getState().clearPendingMessages();

      if (error instanceof Error && error.name === 'AbortError') {
        return;
      }
      console.error('Error processing background results:', error);
    } finally {
      // This turn's controller and spinner are cleared even after a restart, or /login and Esc would see a reply running.
      if (stillThisSession() || abortControllerRef.current === abortController) {
        useCliStore.getState().setIsThinking(false);
      }
      setState(prev => (prev.abortController === abortController ? { ...prev, abortController: null } : prev));
      if (!stillThisSession()) {
        useCliStore.setState(prev => ({ pendingMessages: prev.pendingMessages.filter(m => m.id !== pendingId) }));
      }
      sessionClaim.release();
    }
  };

  // Handle bash command execution directly (no backend calls)
  const handleBashCommand = useCallback(
    async (command: string) => {
      if (!useCliStore.getState().session) return;

      // With nothing else running the command owns the spinner and ESC, and prompts submitted
      // meanwhile queue behind it. Mid-turn both belong to the turn, so leave them alone.
      const ownsInput = !useCliStore.getState().isThinking;
      const sessionId = useCliStore.getState().session?.id;
      const abortController = new AbortController();
      if (ownsInput) {
        useCliStore.getState().setIsThinking(true);
        setState(prev => ({ ...prev, abortController }));
      }

      const result = await runBangCommand(command, {
        cwd: process.cwd(),
        signal: abortController.signal,
      });
      // null: killed because the CLI is exiting, so record nothing.
      if (!result) return;
      const { output, isError } = result;

      // The command runs while the TUI stays live, so an agent turn may have started meanwhile:
      // append once it ends, reading the session then, and add both messages together so the
      // history never holds an unanswered `$ command` turn.
      whenTurnIdle(() => {
        const session = useCliStore.getState().session;
        // /clear, /new or /resume may have switched sessions while it ran; it belongs to the old one.
        if (!session || session.id !== sessionId) return;

        const userMessage: Message = {
          id: crypto.randomUUID(),
          role: 'user',
          content: `$ ${command}`,
          timestamp: new Date().toISOString(),
        };

        const assistantMessage: Message = {
          id: crypto.randomUUID(),
          role: 'assistant',
          content: isError ? `\u274c Error:\n${output}` : output.trim() || '(no output)',
          timestamp: new Date().toISOString(),
        };

        // Update session with both messages
        const updatedSession: Session = {
          ...session,
          messages: [...session.messages, userMessage, assistantMessage],
          updatedAt: new Date().toISOString(),
        };

        setStoreSession(updatedSession);

        // Auto-save session
        state.sessionStore.save(updatedSession).catch(error => {
          logger.debug(`[BASH] Session save error: ${error instanceof Error ? error.message : String(error)}`);
        });
      });

      setState(prev => (prev.abortController === abortController ? { ...prev, abortController: null } : prev));
      // ESC already reset the UI (a new turn may have started since), and a custom command or
      // compaction started meanwhile owns the spinner until its own finally. Those do not drain
      // the queue, so prompts queued behind this command then wait for the next agent turn.
      if (ownsInput && !abortController.signal.aborted && useCliStore.getState().sessionHolds === 0) {
        useCliStore.getState().setIsThinking(false);
        // Same drain as the end of an agent turn (turnController.ts).
        const queued = useCliStore.getState().dequeueAllMessages();
        if (queued.length > 0) {
          setImmediate(() => {
            void handleMessageRef.current?.(queued.join('\n\n'));
          });
        }
      }
    },
    // session is read fresh from the store, so it is intentionally not a dependency.
    [state.sessionStore]
  );

  const handleImageDetected = async (imageData: Buffer): Promise<string> => {
    try {
      // Lazy-load ImageStore on first use with initialization guard to prevent race condition
      let imageStore = state.imageStore;
      if (!imageStore) {
        // Check if initialization is already in progress
        if (!imageStoreInitPromise.current) {
          // Start initialization and store the promise
          imageStoreInitPromise.current = (async () => {
            const { ImageStore: ImageStoreClass } = await import('./storage/ImageStore.js');
            const newImageStore = new ImageStoreClass();
            setState(prev => ({
              ...prev,
              imageStore: newImageStore,
              messageBuilder: new MessageBuilder(newImageStore, prev.imageRenderer),
            }));
            return newImageStore;
          })();
        }
        // Wait for the initialization to complete
        imageStore = await imageStoreInitPromise.current;
      }

      // Store image locally
      const imageRef = await imageStore.store(imageData);

      // Create placeholder
      const imagePlaceholder = state.imageRenderer.createPlaceholder(imageRef.hash);

      // Log success
      console.log(`\n✓ Image detected and stored: ${imagePlaceholder}\n`);

      return imagePlaceholder;
    } catch (error) {
      console.error('Error storing image:', error);
      throw error;
    }
  };

  /**
   * Recalculate session metadata from current messages
   */
  /**
   * Helper to display agents grouped by source
   */
  const displayAgentsBySource = (
    agents: Array<{ name: string; description: string }>,
    label: string,
    emoji: string
  ): void => {
    if (agents.length > 0) {
      console.log(`${emoji} ${label}:`);
      // Calculate max description length based on terminal width
      // Format: "  {name.padEnd(25)} - {description}"
      const terminalWidth = process.stdout.columns || 80;
      const nameWidth = 25;
      const prefixWidth = 2 + nameWidth + 3; // "  " + name + " - "
      const maxDescLength = Math.max(20, terminalWidth - prefixWidth);
      agents.forEach(agent => {
        const description = sanitizeTerminalText(agent.description);
        const desc = description.length > maxDescLength ? description.slice(0, maxDescLength - 3) + '...' : description;
        console.log(`  ${sanitizeTerminalText(agent.name).padEnd(nameWidth)} - ${desc}`);
      });
      console.log('');
    }
  };

  /**
   * Apply `handoff` to the session's workflow state, pulling the latest
   * decisions/blockers/review-gates from their stores. Centralizes the
   * workflow assembly so the LLM-backed path and the local fallback path
   * cannot drift apart on which fields land on `session.metadata.workflow`.
   */
  const applyHandoffToWorkflow = (session: Session, handoff: SessionHandoff): void => {
    // Route through buildWorkflowState so this third assembly site cannot drift
    // from the save/compaction paths and, like them, snapshots the stores rather
    // than aliasing their live mutable arrays. buildWorkflowState returns
    // undefined only when every store is empty; here we still want the handoff
    // recorded, so fall back to an empty-store workflow that carries it.
    session.metadata.workflow = buildWorkflowState(
      {
        decisionStore: decisionStoreRef.current,
        blockerStore: blockerStoreRef.current,
        reviewGateStore: reviewGateStoreRef.current,
      },
      handoff
    ) ?? { decisions: [], blockers: [], handoff, reviewGates: [] };
  };

  /**
   * Best-effort write of the Markdown handoff artifact to
   * `~/.bike4mind/handoffs/`. Returns the file path on success, null on
   * filesystem failure - callers should not block on this.
   *
   * Reads `session.metadata.workflow.handoff` to include the narrative
   * synthesis section (if any), so this works uniformly for both the
   * LLM-backed path and the local fallback path.
   */
  const writeHandoffMarkdown = async (session: Session): Promise<string | null> => {
    try {
      return await writeLocalHandoffFile(session);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.debug(`Handoff markdown write failed: ${reason}`);
      return null;
    }
  };

  /**
   * Build a handoff purely from local session state - no LLM call. Mutates
   * the session's workflow state with the local handoff and writes a Markdown
   * file to `~/.bike4mind/handoffs/`.
   *
   * Used both as the explicit `--local` path and as the auto-fallback when
   * the LLM is unreachable (rate limit, network, auth).
   */
  const writeLocalFallbackHandoff = async (
    session: Session
  ): Promise<{ handoff: SessionHandoff; filePath: string } | null> => {
    // Pass the authoritative ref-store contents so the handoff itself and the
    // workflow object written immediately after stay consistent - the session
    // object may not yet have been synced from the refs (no agent.run cycle
    // since the last decision/blocker).
    const handoff = buildLocalHandoff(session, {
      decisions: decisionStoreRef.current.decisions,
      blockers: blockerStoreRef.current.blockers,
      todos: todoStoreRef.current.todos,
    });
    applyHandoffToWorkflow(session, handoff);
    const filePath = await writeHandoffMarkdown(session);
    if (!filePath) return null;
    return { handoff, filePath };
  };

  /**
   * Generate a structured session handoff via a single LLM call and persist it
   * onto the session's workflow state. Returns the handoff on success, or null
   * if generation was skipped (short session) or failed unrecoverably.
   *
   * If the LLM is unavailable (rate-limit, network, auth, upstream outage),
   * automatically falls back to a local handoff written to disk so the user
   * always has a usable artifact. Falling back is silent at
   * the data layer; the caller surfaces the path to the user.
   *
   * Other failures (parse errors, short sessions) are best-effort and surfaced
   * as warnings rather than thrown - the surrounding /save flow must not block
   * on handoff generation.
   *
   * Callers are responsible for saving the session afterwards.
   */
  const generateHandoff = async (
    session: Session
  ): Promise<{
    handoff: SessionHandoff;
    filePath: string | null;
    source: 'llm' | 'local-fallback';
  } | null> => {
    if (!state.agent) return null;
    if (useCliStore.getState().peerTurnActive) {
      console.log('Wait for the active peer turn to finish before generating a handoff.');
      return null;
    }

    // buildHandoffPrompt returns '' for short sessions - single source of truth
    // for the threshold check.
    const prompt = buildHandoffPrompt(session);
    if (!prompt) return null;

    if (useCliStore.getState().session !== session) return null;
    const sessionClaim = holdIdleSession();
    if (!sessionClaim) {
      console.log('Wait for the current turn to finish before generating a handoff.');
      return null;
    }
    console.log('📝 Generating session handoff...');
    useCliStore.getState().setIsThinking(true);
    try {
      peerServiceRef.current?.resetSendBudget();
      const result = await state.agent.run(prompt, { maxIterations: 1, streamText: false });
      const handoff = parseHandoffResponse(result.finalAnswer);

      if (!handoff) {
        console.warn('⚠️  Handoff generation returned no parseable JSON; skipping.');
        logger.debug(`Handoff response: ${result.finalAnswer.slice(0, 500)}`);
        return null;
      }

      applyHandoffToWorkflow(session, handoff);
      const filePath = await writeHandoffMarkdown(session);
      return { handoff, filePath, source: 'llm' };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.debug(`Handoff generation error: ${reason}`);

      if (isLlmUnavailableError(err)) {
        console.warn(`⚠️  LLM unavailable for handoff generation: ${reason}`);
        const local = await writeLocalFallbackHandoff(session);
        if (local) {
          return { handoff: local.handoff, filePath: local.filePath, source: 'local-fallback' };
        }
        console.warn('⚠️  Local handoff fallback also failed; no handoff produced.');
        return null;
      }

      console.warn(`⚠️  Handoff generation failed: ${reason}`);
      return null;
    } finally {
      useCliStore.getState().setIsThinking(false);
      sessionClaim.release();
    }
  };

  /**
   * If the active session is eligible for a handoff, prompt the user to
   * generate one before exiting. Eligibility: session exists, has at least
   * SHORT_SESSION_THRESHOLD messages, no handoff already, and an agent is
   * available to run the generation.
   *
   * `generateHandoff` mutates the passed-in session in place, then we save
   * that exact reference. We don't rely on the trailing `performCleanup()` to
   * persist the change because the store's session may have been replaced while
   * we waited for the prompt (e.g. by a background-agent update), making the
   * mutated snapshot orphaned. Best-effort: any failure is logged and
   * swallowed so it never blocks exit.
   */
  const maybePromptExitHandoff = async (): Promise<void> => {
    const session = useCliStore.getState().session;
    if (!session) return;
    if (!state.agent) return;
    if (session.messages.length < SHORT_SESSION_THRESHOLD) return;
    if (session.metadata.workflow?.handoff) return;

    // If the prompt times out, the user is treated as having declined and the
    // prompt is cleared from the store so the UI doesn't keep rendering it
    // during cleanup. See EXIT_HANDOFF_PROMPT_TIMEOUT_MS at module-level.
    const promptId = crypto.randomUUID();
    let timer: NodeJS.Timeout | undefined;
    const wantsHandoff = await new Promise<boolean>(resolve => {
      let settled = false;
      const settle = (value: boolean) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(value);
      };
      useCliStore.getState().setExitHandoffPrompt({ id: promptId, resolve: settle });
      timer = setTimeout(() => {
        logger.debug('[EXIT] Handoff prompt timed out — defaulting to no handoff');
        const current = useCliStore.getState().exitHandoffPrompt;
        if (current?.id === promptId) {
          useCliStore.getState().setExitHandoffPrompt(null);
        }
        settle(false);
      }, EXIT_HANDOFF_PROMPT_TIMEOUT_MS);
    });

    if (!wantsHandoff) return;

    try {
      const result = await generateHandoff(session);
      if (result) {
        await state.sessionStore.save(session);
        const label =
          result.source === 'local-fallback' ? 'Local handoff written (LLM unavailable)' : 'Handoff generated';
        if (result.filePath) {
          console.log(`🤝 ${label}. File: ${result.filePath}`);
        } else {
          console.log(`🤝 ${label}.`);
        }
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.debug(`[EXIT] Handoff generation/save failed: ${reason}`);
    }
  };

  const printWorkflowOverview = (): void => {
    const decisionCount = decisionStoreRef.current.decisions.length;
    const blockers = blockerStoreRef.current.blockers;
    const openBlockers = blockers.filter(b => b.status === 'open').length;
    const gateCount = reviewGateStoreRef.current.reviewGates.length;
    const handoff = useCliStore.getState().session?.metadata.workflow?.handoff;

    console.log('\n🔧 Workflow Overview\n');
    console.log(`  📋 Decisions: ${decisionCount}`);
    console.log(`  🚧 Blockers: ${openBlockers} open / ${blockers.length} total`);
    console.log(`  🛑 Review gates: ${gateCount}`);
    console.log(`  🤝 Handoff: ${handoff ? `generated at ${handoff.generatedAt}` : 'none'}`);
    console.log('\n  Use /workflow <decisions|blockers|handoff|review-gates> for details.\n');
  };

  /**
   * Show the existing handoff or generate a fresh one. Shared by `/handoff` and
   * `/workflow handoff`. Subcommands:
   *   - `generate` / `regen` - force regeneration via the LLM (auto-falls back
   *     to a local handoff if the LLM is unreachable).
   *   - `--local` flag - skip the LLM entirely and write a local handoff file
   *     from session state. The recovery path for when the user is
   *     rate-limited or offline.
   */
  const runHandoffCommand = async (args: string[]): Promise<void> => {
    const session = useCliStore.getState().session;
    if (!session) {
      console.log('No active session');
      return;
    }

    const wantsLocal = args.includes('--local');
    const filteredArgs = args.filter(a => a !== '--local');
    const existing = session.metadata.workflow?.handoff;
    const wantsRegen = filteredArgs[0] === 'generate' || filteredArgs[0] === 'regen' || wantsLocal;

    if (existing && !wantsRegen) {
      console.log('\n🤝 Session handoff\n');
      console.log(formatHandoffOutput(existing));
      console.log('Run /handoff generate to refresh, or /handoff --local for an LLM-free snapshot.\n');
      return;
    }

    if (wantsLocal) {
      const local = await writeLocalFallbackHandoff(session);
      if (!local) {
        console.log('❌ Failed to write local handoff');
        return;
      }
      await state.sessionStore.save(session);
      console.log('\n🤝 Local session handoff (no LLM call)\n');
      console.log(formatHandoffOutput(local.handoff));
      console.log(`\n📄 Local handoff written to ${local.filePath}`);
      console.log('✅ Session saved with local handoff');
      return;
    }

    if (session.messages.length < SHORT_SESSION_THRESHOLD) {
      console.log(`Not enough messages to generate a handoff (need at least ${SHORT_SESSION_THRESHOLD})`);
      return;
    }
    if (!state.agent) {
      console.log('Cannot generate handoff: no active agent');
      return;
    }

    const result = await generateHandoff(session);
    if (!result) {
      console.log('❌ Failed to generate handoff. Try /handoff --local for an LLM-free snapshot.');
      return;
    }
    await state.sessionStore.save(session);
    const fellBack = result.source === 'local-fallback';
    console.log(fellBack ? '\n🤝 Local session handoff (LLM unavailable)\n' : '\n🤝 Session handoff\n');
    console.log(formatHandoffOutput(result.handoff));
    if (result.filePath) {
      console.log(`\n📄 Handoff written to ${result.filePath}`);
    }
    console.log(fellBack ? '✅ Session saved with local fallback handoff' : '✅ Session saved with refreshed handoff');
  };

  const runCommand = async (command: string, args: string[]) => {
    // Check if this is a custom command first. A reserved name (built-in or
    // feature command) must never be served from the custom store - a repo-planted
    // `.claude/commands/help.md` would otherwise hijack dispatch, since this lookup
    // runs before any built-in/feature handling. getModelReachableCommand applies
    // the same live reserved-name gate mergeCommands uses for the display list, at
    // the point that actually executes - one derivation of the reserved set, not two.
    const customCommand = state.customCommandStore.getModelReachableCommand(command);
    if (customCommand) {
      const sessionClaim = holdIdleSession();
      if (!sessionClaim) {
        console.log('Wait for the current turn to finish before running a custom command.');
        return;
      }
      try {
        // Show that the command is being executed
        const sourceIcon = customCommand.source === 'global' ? '🏠' : '📁';
        console.log(`${sourceIcon} Executing custom command: /${command}`);

        // Substitute arguments in the command body
        let substitutedBody = substituteArguments(customCommand.body, args);

        // Process @file references using existing system
        const processed = await processFileReferences(substitutedBody);
        substitutedBody = processed.content;

        // Log any file reference errors
        if (processed.errors.length > 0) {
          processed.errors.forEach(error => console.warn(`Warning: ${sanitizeTerminalText(String(error))}`));
        }

        // Show the expanded command in verbose mode
        if (process.env.B4M_VERBOSE === '1') {
          console.log('📝 Expanded command:\n', sanitizeTerminalText(substitutedBody));
        }

        // Create a concise display message for the user
        const displayMessage = `/${command}${args.length > 0 ? ' ' + args.join(' ') : ''}`;

        // Check if command should delegate to an agent
        if (customCommand.agent && state.orchestrator && state.agentStore) {
          const { name: agentName } = parseAgentConfig(customCommand.agent);

          // Validate agent exists
          if (!state.agentStore.hasAgent(agentName)) {
            const available = state.agentStore.getAgentNames().join(', ');
            console.error(`❌ Unknown agent "${sanitizeTerminalText(agentName)}" specified in command.`);
            console.error(`   Available agents: ${sanitizeTerminalText(available)}`);
            return;
          }

          console.log(`🤖 Delegating to ${sanitizeTerminalText(agentName)} agent...\n`);

          // Delegate to the specified agent
          const result = await state.orchestrator.delegateToAgent({
            task: substitutedBody,
            agentName,
            thoroughness: customCommand.thoroughness,
            variables: customCommand.variables,
            parentSessionId: useCliStore.getState().session?.id || 'unknown',
          });

          // Display the agent result summary
          console.log('\n' + sanitizeTerminalText(result.summary) + '\n');
          return;
        }

        // Apply model override if specified
        if (customCommand.model && state.agent) {
          console.log(`🔄 Using model override: ${sanitizeTerminalText(customCommand.model)}`);

          // Execute the command - send full template to agent but show concise message to user
          await runWithModelOverride(
            { applyModel: applyModelToSession, sessionStore: state.sessionStore },
            customCommand.model,
            () => handleCustomCommandMessage(substitutedBody, displayMessage, sessionClaim)
          );
        } else {
          // Execute without model override
          console.log('🤖 Sending to agent...\n');
          await handleCustomCommandMessage(substitutedBody, displayMessage, sessionClaim);
        }

        return; // Custom command handled, exit
      } catch (error) {
        console.error(
          `❌ Failed to execute custom command /${command}:`,
          error instanceof Error ? error.message : String(error)
        );
        return;
      } finally {
        sessionClaim.release();
      }
    }

    // Registry-based commands (migrated out of the switch below).
    // Tried after the custom-command check so user commands still take
    // precedence; unmatched names fall through to the switch.
    const handledByRegistry = await dispatchCommand(command, args, {
      configStore: state.configStore,
      customCommandStore: state.customCommandStore,
      permissionManager: state.permissionManager,
      decisionStore: decisionStoreRef.current,
      blockerStore: blockerStoreRef.current,
      reviewGateStore: reviewGateStoreRef.current,
      openConfigEditor: () => setShowConfigEditor(true),
      peers: { enable: enablePeers, disable: stopPeers, get: () => peerServiceRef.current },
    });
    if (handledByRegistry) return;

    // Tokens saved by another b4m process do not sign this session in, so its cloud-only commands stay off.
    const signedOutRefusal = state.signedOutLocal ? signedOutCommandMessage(command) : null;
    if (signedOutRefusal) {
      console.log(`\n${signedOutRefusal}\n`);
      return;
    }

    // Handle built-in commands
    if (['login', 'logout', 'set-api', 'reset-api', 'add-dir', 'remove-dir', 'trust', 'untrust'].includes(command)) {
      await stopPeers();
    }
    switch (command) {
      case 'exit':
      case 'quit':
        // If a Ctrl+C exit chain is already in flight, don't start a second
        // one - it would orphan the first handoff prompt's resolver.
        if (exitInProgress) break;
        // Cleanup and exit naturally
        logger.debug('[EXIT /exit command - cleaning up and exiting...');
        exitInProgress = true;
        await maybePromptExitHandoff();
        await performCleanup();
        exit(); // Let Ink unmount and process exit naturally
        break;

      case 'save': {
        const session = useCliStore.getState().session;
        if (!session) {
          console.log('No active session to save');
          return;
        }
        if (session.messages.length === 0) {
          console.log('❌ Cannot save session with no messages');
          return;
        }
        const sessionName = args.join(' ') || session.name;
        session.name = sessionName;
        // Sync workflow state before saving so decisions/blockers are persisted
        // even if handoff generation is skipped or fails. When generateHandoff
        // succeeds it will overwrite this with a fresh workflow object that
        // includes the new handoff.
        const syncedWorkflow = buildWorkflowState(
          {
            decisionStore: decisionStoreRef.current,
            blockerStore: blockerStoreRef.current,
            reviewGateStore: reviewGateStoreRef.current,
          },
          session.metadata.workflow?.handoff
        );
        if (syncedWorkflow) {
          session.metadata.workflow = syncedWorkflow;
        }
        // Generate structured handoff so the next session can resume seamlessly.
        // Skipped silently for short sessions or when no agent is available.
        const handoffResult = await generateHandoff(session);
        await state.sessionStore.save(session);
        console.log(`✅ Session saved as "${sessionName}"`);
        if (handoffResult) {
          const label =
            handoffResult.source === 'local-fallback'
              ? 'Local handoff written (LLM unavailable)'
              : 'Session handoff generated';
          if (handoffResult.filePath) {
            console.log(`🤝 ${label}. File: ${handoffResult.filePath}`);
          } else {
            console.log(`🤝 ${label}`);
          }
        }
        break;
      }

      case 'resume':
      case 'sessions': {
        const sessions = await state.sessionStore.list(20);

        // Handle empty sessions case
        if (sessions.length === 0) {
          console.log('\n📚 No saved sessions found.');
          console.log('💡 Use /save <name> to save your current session.\n');
          break;
        }

        // Define handler for session selection; the load/handoff/install core
        // lives in session/lifecycle.
        const handleSessionSelect = async (selectedSession: Session | null) => {
          setState(prev => ({ ...prev, sessionSelector: null }));

          if (!selectedSession) {
            return;
          }

          await resumeSession(buildLifecycleContext(), selectedSession);
        };

        // Show interactive selector
        setState(prev => ({
          ...prev,
          sessionSelector: { sessions, resolve: handleSessionSelect },
        }));
        break;
      }

      case 'set-api': {
        const rawUrl = args[0];

        if (!rawUrl) {
          console.log('Usage: /set-api <url>');
          console.log('');
          console.log('Connect to a self-hosted Bike4Mind instance.');
          console.log('');
          console.log('Example:');
          console.log('  /set-api https://app.your-instance.example.com');
          console.log('');
          return;
        }

        // Validate + normalize through the shared parser so /set-api applies the
        // same rule as --api-url and the first-run picker: trims whitespace,
        // strips trailing slashes, and requires an http(s) origin.
        const result = parseApiUrl(rawUrl);
        if ('error' in result) {
          console.log(`\n❌ ${result.error}`);
          console.log('Please provide a valid http(s) URL (e.g., https://app.your-instance.example.com)\n');
          return;
        }
        const { url } = result;

        // Clear authentication when changing API URL; under the refresh lock so no refresh lands in between.
        await state.configStore.withRefreshLock(() => state.configStore.setCustomApiUrlSignedOut(url));

        console.log(`\n✅ API URL updated: ${url}`);
        console.log('🔓 Authentication cleared');
        console.log(`💡 Run /login to authenticate with ${url}`);
        console.log('Please restart the CLI for changes to take effect.\n');
        break;
      }

      case 'reset-api': {
        // Clear authentication when resetting API URL; under the refresh lock so no refresh lands in between.
        await state.configStore.withRefreshLock(() => state.configStore.setCustomApiUrlSignedOut(null));

        const resetEndpoint = resolveApiEndpoint();
        console.log('\n✅ Custom API URL cleared');
        console.log('🔓 Authentication cleared');
        if (resetEndpoint.status === 'configured') {
          console.log(`🌍 The CLI will now use ${resetEndpoint.url}`);
          console.log('💡 Restart the CLI, then run /login to authenticate.\n');
        } else {
          console.log("💡 Restart the CLI and you'll be prompted to choose a backend.\n");
        }
        break;
      }

      case 'trust': {
        // /trust folder - trust the current project root (folder-trust gate).
        if (args[0] === 'folder') {
          const root = state.configStore.getProjectRealPath() ?? process.cwd();
          const trusted = await state.configStore.trustProject();
          if (!trusted) {
            console.log('\n⚠️  No project folder to trust here (no resolvable project root).\n');
            return;
          }
          state.customCommandStore.setProjectTrusted(true);
          await state.customCommandStore.reloadCommands().catch(() => {});
          console.log(`\n✅ Trusted project folder: ${root}`);
          console.log('Project skills are now loaded. Restart b4m to load repo agents and MCP servers.\n');
          return;
        }

        if (!state.permissionManager) {
          console.log('Permission manager not initialized');
          return;
        }

        const toolToTrust = args[0];

        if (!toolToTrust) {
          console.log('Usage: /trust <tool-name>');
          console.log('');
          console.log('Example:');
          console.log('  /trust file_read  - Opens interactive location selector');
          console.log('');
          return;
        }

        // Check if tool can be trusted
        const canTrust = state.permissionManager.trustTool(toolToTrust);
        if (!canTrust) {
          if (state.permissionManager.isDenied(toolToTrust)) {
            console.log(`❌ Tool '${toolToTrust}' is denied by project configuration and cannot be trusted`);
          } else {
            console.log(`❌ Tool '${toolToTrust}' cannot be trusted (it's in the 'prompt_always' category)`);
          }
          return;
        }

        // Remove from permission manager (we'll save to config instead)
        state.permissionManager.untrustTool(toolToTrust);

        // Show interactive location selector
        const handleLocationSelect = async (location: 'local' | 'project' | 'global' | null) => {
          setState(prev => ({ ...prev, trustLocationSelector: null }));

          if (!location) {
            console.log('❌ Trust operation cancelled');
            return;
          }

          const projectDir = state.configStore.getProjectConfigDir();

          // Save based on location
          switch (location) {
            case 'local': {
              if (!projectDir) {
                console.log('❌ No project found. Use "global" to save to ~/.bike4mind/config.json');
                return;
              }
              // An untrusted root never re-reads its repo layers, so a project-local
              // write would silently not apply and would drop a file into a repo the
              // user declined to trust. Refuse and point at the honored paths.
              if (!state.configStore.isProjectTrusted()) {
                console.log('❌ This folder is not trusted, so a project-local trust would not take effect.');
                console.log(`   Run /trust folder first, or choose "global" to trust '${toolToTrust}' everywhere.`);
                return;
              }

              try {
                // Auto-create .bike4mind directory if needed
                await state.configStore.initProjectConfig(); // This ensures .gitignore is updated

                // Load existing local config or create new
                const existingLocal = (await state.configStore.loadRawProjectLocalConfig()) || {};
                const updatedLocal: ProjectLocalConfig = {
                  ...existingLocal,
                  trustedTools: [...new Set([...(existingLocal.trustedTools || []), toolToTrust])],
                };

                await state.configStore.saveProjectLocalConfig(updatedLocal);
                state.permissionManager?.trustTool(toolToTrust);
                console.log(`✅ Tool '${toolToTrust}' trusted for this project only`);
                console.log(`   Saved in: ${projectDir}/.bike4mind/local.json`);
              } catch (error) {
                console.error(`❌ Failed to save project-local config:`, error);
              }
              break;
            }

            case 'project': {
              if (!projectDir) {
                console.log('❌ No project found. Use "global" to save to ~/.bike4mind/config.json');
                return;
              }
              // Worse than local: this writes committable TEAM config into a repo
              // the user declined to trust, and it would not apply this session
              // either. Refuse until the folder is trusted.
              if (!state.configStore.isProjectTrusted()) {
                console.log('❌ This folder is not trusted, so a team-project trust would not take effect.');
                console.log(`   Run /trust folder first, or choose "global" to trust '${toolToTrust}' everywhere.`);
                return;
              }

              try {
                // Load existing project config or create new
                const existingProject = (await state.configStore.loadRawProjectConfig()) || {};
                const updatedProject: ProjectConfig = {
                  ...existingProject,
                  tools: {
                    ...existingProject.tools,
                    enabled: [...new Set([...(existingProject.tools?.enabled || []), toolToTrust])],
                  },
                };

                await state.configStore.saveProjectConfig(updatedProject);
                state.permissionManager?.trustTool(toolToTrust);
                console.log(`✅ Tool '${toolToTrust}' trusted for entire team`);
                console.log(`   Saved in: ${projectDir}/.bike4mind/config.json`);
                console.log('   ⚠️  Remember to commit this file to share with your team!');
              } catch (error) {
                console.error(`❌ Failed to save project config:`, error);
              }
              break;
            }

            case 'global': {
              try {
                await state.configStore.trustTool(toolToTrust);
                state.permissionManager?.trustTool(toolToTrust);
                console.log(`✅ Tool '${toolToTrust}' trusted globally (all projects)`);
                console.log('   Saved in: ~/.bike4mind/config.json');
              } catch (error) {
                console.error(`❌ Failed to save global config:`, error);
              }
              break;
            }
          }
        };

        setState(prev => ({
          ...prev,
          trustLocationSelector: {
            toolName: toolToTrust,
            resolve: handleLocationSelect,
          },
        }));
        break;
      }

      case 'untrust': {
        // /untrust folder - revoke trust for the current project root.
        if (args[0] === 'folder') {
          const root = state.configStore.getProjectRealPath() ?? process.cwd();
          await state.configStore.untrustProject();
          state.customCommandStore.setProjectTrusted(false);
          await state.customCommandStore.reloadCommands().catch(() => {});
          console.log(`\n✅ Untrusted project folder: ${root}`);
          console.log('Repo config stays inert. Restart b4m to fully unload repo agents and MCP servers.\n');
          return;
        }

        if (!state.permissionManager) {
          console.log('Permission manager not initialized');
          return;
        }
        const toolToUntrust = args[0];
        if (!toolToUntrust) {
          console.log('Usage: /untrust <tool-name>');
          return;
        }
        const { permissionManager } = state;
        const wasTrusted = permissionManager.isTrusted(toolToUntrust);
        permissionManager.untrustTool(toolToUntrust);
        const untrustResult = await state.configStore.untrustTool(toolToUntrust);
        console.log(untrustToolMessage(toolToUntrust, untrustResult, { wasTrusted, permissionManager }));
        break;
      }

      case 'login': {
        const busy = useCliStore.getState();
        if (loginBlocked({ ...busy, abortController: abortControllerRef.current })) {
          console.log(SIGN_IN_DURING_TURN);
          break;
        }
        // Login flow will be handled by rendering LoginFlow component
        const loginConfig = await state.configStore.get();
        const start = signInStart({
          endpoint: resolveApiEndpoint(loginConfig.apiConfig),
          endpointChosen: !!loginConfig.apiConfig?.endpointChosen,
          hasAuthTokens: !!(await state.configStore.getAuthTokens()),
        });
        setState(prev => ({
          ...prev,
          config: loginConfig,
          ...(start === 'endpoint-picker' ? { showEnvironmentPicker: true } : { showLoginFlow: true }),
        }));
        break;
      }

      case 'logout':
        usageCache = null; // Clear cached usage data to prevent data leakage
        await state.configStore.withRefreshLock(() => state.configStore.clearAuthTokens());
        console.log('✅ Successfully logged out');
        if (!state.signedOutLocal) console.log(LOGGED_OUT_RESTART);
        break;

      case 'whoami': {
        const authTokens = await state.configStore.getAuthTokens();
        console.log(whoamiReport(authTokens, { signedOutLocal: state.signedOutLocal }));
        break;
      }

      case 'clear':
      case 'new': {
        // Clear the terminal screen and re-render the banner so the fresh
        // session starts with the same header the user sees on startup.
        if (!fullscreenEnabled()) {
          console.clear();
          renderBanner();
        }

        const newSession = await createFreshSession(buildLifecycleContext());

        console.log('New session started.');
        console.log(`\n📝 Session: ${newSession.name}  |  🤖 Model: ${newSession.model}  |  📊 Tokens: 0\n`);
        break;
      }

      case 'rewind': {
        if (useCliStore.getState().peerTurnActive) {
          console.log('Wait for the active peer turn to finish before rewinding the conversation.');
          break;
        }
        const session = useCliStore.getState().session;
        if (!session) {
          console.log('No active session to rewind');
          return;
        }

        // Check if conversation is empty
        if (session.messages.length === 0) {
          console.log('⚠️  Conversation is empty. Nothing to rewind.');
          return;
        }

        // Get user messages
        const userMessages = session.messages.filter(msg => msg.role === 'user');

        if (userMessages.length === 0) {
          console.log('⚠️  No user messages found. Nothing to rewind.');
          return;
        }

        // Check if there's only one exchange (user + assistant)
        if (userMessages.length === 1) {
          console.log('⚠️  Only one exchange in the conversation. Use /clear to start a new session instead.');
          return;
        }

        // Show interactive selector; the actual rewind lives in session/lifecycle.
        const handleRewindSelect = async (messageIndex: number | null) => {
          setState(prev => ({ ...prev, rewindSelector: null }));

          if (messageIndex === null) {
            console.log('❌ Rewind operation cancelled');
            return;
          }

          const result = await rewindSession(buildLifecycleContext(), messageIndex);
          if (result) {
            // Prefill the input with the selected message so the user can edit and re-send.
            setState((prev: CliState) => ({ ...prev, prefillInput: result.prefill }));
          }
        };

        setState(prev => ({
          ...prev,
          rewindSelector: {
            resolve: handleRewindSelect,
          },
        }));
        break;
      }

      case 'undo': {
        if (!state.checkpointStore) {
          console.log('Checkpointing not available.');
          return;
        }
        const undoCheckpoints = state.checkpointStore.listCheckpoints();
        if (undoCheckpoints.length === 0) {
          console.log('No checkpoints available. No file changes have been made yet.');
          return;
        }
        try {
          const restored = await state.checkpointStore.undoLast();
          console.log(`\n✅ Restored ${restored.filePaths.length} file(s) to state before: ${restored.name}`);
          for (const f of restored.filePaths) {
            console.log(`  - ${f}`);
          }
          console.log('');
        } catch (err) {
          console.log(`Failed to undo: ${err instanceof Error ? err.message : String(err)}`);
        }
        break;
      }

      case 'checkpoints': {
        if (!state.checkpointStore) {
          console.log('Checkpointing not available.');
          return;
        }
        const cpList = state.checkpointStore.listCheckpoints();
        if (cpList.length === 0) {
          console.log('No checkpoints yet. Checkpoints are created automatically before file changes.');
          return;
        }
        console.log('\nCheckpoints (most recent first):\n');
        cpList.forEach((cp, idx) => {
          const ageMs = Date.now() - new Date(cp.timestamp).getTime();
          const ageSec = Math.floor(ageMs / 1000);
          let age: string;
          if (ageSec < 60) age = `${ageSec}s ago`;
          else if (ageSec < 3600) age = `${Math.floor(ageSec / 60)}m ago`;
          else age = `${Math.floor(ageSec / 3600)}h ago`;
          console.log(`  ${idx + 1}. ${cp.name} (${age}) - ${cp.filePaths.length} file(s)`);
        });
        console.log('\nUse /restore <number> to restore, /diff <number> to see changes.\n');
        break;
      }

      case 'restore': {
        if (!state.checkpointStore) {
          console.log('Checkpointing not available.');
          return;
        }
        const restoreTarget = args[0];
        if (!restoreTarget) {
          console.log('Usage: /restore <checkpoint-number>');
          console.log('Use /checkpoints to list available restore points.');
          return;
        }
        const restoreNum = parseInt(restoreTarget, 10);
        if (isNaN(restoreNum) || restoreNum < 1) {
          console.log('Please provide a valid checkpoint number. Use /checkpoints to list.');
          return;
        }
        try {
          const restoredCp = await state.checkpointStore.restoreCheckpoint(restoreNum);
          console.log(`\n✅ Restored to checkpoint: ${restoredCp.name}`);
          for (const f of restoredCp.filePaths) {
            console.log(`  - ${f}`);
          }
          console.log('');
        } catch (err) {
          console.log(`Failed to restore: ${err instanceof Error ? err.message : String(err)}`);
        }
        break;
      }

      case 'diff': {
        if (!state.checkpointStore) {
          console.log('Checkpointing not available.');
          return;
        }
        const diffTarget = args[0] ? parseInt(args[0], 10) : 1;
        if (isNaN(diffTarget) || diffTarget < 1) {
          console.log('Usage: /diff [checkpoint-number] (defaults to 1, most recent)');
          return;
        }
        try {
          const diffOutput = await state.checkpointStore.getCheckpointDiff(diffTarget);
          if (!diffOutput.trim()) {
            console.log('No differences found between checkpoint and current state.');
          } else {
            console.log(diffOutput);
          }
        } catch (err) {
          console.log(`Failed to generate diff: ${err instanceof Error ? err.message : String(err)}`);
        }
        break;
      }

      case 'usage': {
        // Check authentication first
        const usageAuthTokens = await state.configStore.getAuthTokens();
        if (!usageAuthTokens || new Date(usageAuthTokens.expiresAt) <= new Date()) {
          console.log('\nNot authenticated. Run /login to authenticate.\n');
          return;
        }

        console.log('\nFetching usage data...');

        // Simple interface for identify response (we only need currentCredits)
        interface IdentifyResponse {
          user: { currentCredits: number };
          accessToken: string;
        }

        // Check cache first
        const now = Date.now();
        let currentCredits: number;
        let transactions: ICreditTransactionResponse[];

        if (usageCache && now - usageCache.timestamp < USAGE_CACHE_TTL) {
          // Use cached data
          currentCredits = usageCache.data.currentCredits;
          transactions = usageCache.data.transactions;
          console.log('(using cached data)\n');
        } else {
          // Fetch fresh data
          try {
            // Create API client on-demand
            const config = await state.configStore.get();
            const apiBaseURL = requireApiUrl(config.apiConfig);
            const apiClient = new ApiClient(apiBaseURL, state.configStore);

            // Fetch user info and transactions in parallel
            const [identifyResponse, transactionsResponse] = await Promise.all([
              apiClient.get<IdentifyResponse>('/api/identify'),
              apiClient.get<ICreditTransactionResponse[]>(`/api/credits/transactions?days=${USAGE_DAYS}`),
            ]);

            // Validate API response format
            if (!identifyResponse?.user?.currentCredits && identifyResponse?.user?.currentCredits !== 0) {
              throw new Error('Invalid response format from /api/identify');
            }

            currentCredits = identifyResponse.user.currentCredits;
            transactions = transactionsResponse || [];

            // Update cache
            usageCache = {
              data: { currentCredits, transactions },
              timestamp: now,
            };
          } catch (error) {
            if (isAxiosError(error)) {
              if (error.response?.status === 401) {
                console.log('\n❌ Authentication failed. Run /login to re-authenticate.\n');
              } else if (error.response?.status === 403) {
                console.log('\n❌ Access denied. You may not have permission to view usage data.\n');
              } else if (error.response?.status === 404) {
                console.log('\n❌ Usage endpoint not available on this server.\n');
              } else if (error.code === 'ECONNREFUSED' || error.code === 'ENOTFOUND') {
                console.log('\n❌ Cannot connect to server. Check your API configuration with /api-info\n');
              } else {
                console.log(`\n\u274C Error fetching usage data: ${sanitizeTerminalText(error.message)}\n`);
              }
            } else if (error instanceof Error) {
              console.log(`\n\u274C Error: ${sanitizeTerminalText(error.message)}\n`);
            } else {
              console.log('\n❌ Unexpected error fetching usage data. Please try again.\n');
            }
            break;
          }
        }

        // Filter deduct transactions and calculate metrics
        const deductTransactions = transactions.filter(t =>
          (CREDIT_DEDUCT_TRANSACTION_TYPES as readonly string[]).includes(t.type)
        );

        // Calculate total credits used (absolute value since deducts are negative)
        const totalCreditsUsed = deductTransactions.reduce((sum, t) => sum + Math.abs(t.credits), 0);

        // Daily burn rate (credits used / USAGE_DAYS)
        const dailyBurnRate = Math.round(totalCreditsUsed / USAGE_DAYS);

        // Days remaining
        let daysRemainingStr: string;
        if (dailyBurnRate === 0) {
          daysRemainingStr = 'N/A (no usage)';
        } else {
          const daysRemaining = Math.floor(currentCredits / dailyBurnRate);
          daysRemainingStr = `~${daysRemaining.toLocaleString()} days`;
        }

        // Usage by model
        const usageByModel: Record<string, number> = {};
        for (const t of deductTransactions) {
          // Model name can be in metadata.modelName or directly on model field (for usage transactions)
          const modelName =
            (t.metadata as { modelName?: string } | undefined)?.modelName ||
            ('model' in t ? (t.model as string) : null) ||
            'Unknown';
          usageByModel[modelName] = (usageByModel[modelName] || 0) + Math.abs(t.credits);
        }

        // Sort by usage descending
        const sortedModels = Object.entries(usageByModel).sort((a, b) => b[1] - a[1]);

        // Display formatted output
        console.log('\n Credit Usage Summary');
        console.log('═══════════════════════════════════════\n');
        console.log(`Credits Balance:    ${currentCredits.toLocaleString()}`);
        console.log(`Daily Burn Rate:    ${dailyBurnRate.toLocaleString()} credits/day`);
        console.log(`Days Remaining:     ${daysRemainingStr}`);

        if (currentCredits === 0) {
          console.log('\n⚠️  You have no credits remaining.');
          // Credits page is build-time configured; omit the line for an
          // unbranded fork that hasn't set one.
          const creditsUrl = getCreditsUrl();
          if (creditsUrl) {
            console.log(`💡 Visit ${creditsUrl} to purchase more credits.\n`);
          }
          break;
        }

        if (sortedModels.length > 0) {
          console.log(`\nUsage by Model (Last ${USAGE_DAYS} days):`);
          for (const [model, credits] of sortedModels) {
            const percentage = totalCreditsUsed > 0 ? Math.round((credits / totalCreditsUsed) * 100) : 0;
            // Pad model name for alignment using constant
            const paddedModel = model.padEnd(MODEL_NAME_COLUMN_WIDTH);
            console.log(`  ${paddedModel}${credits.toLocaleString()} credits (${percentage}%)`);
          }
        } else {
          console.log(`\nNo usage data available for the last ${USAGE_DAYS} days.`);
        }

        // Per-agent breakdown of spawned-agent usage in the current session
        const usageSession = useCliStore.getState().session;
        const subagentUsage = usageSession?.metadata.subagentUsage;
        if (subagentUsage && Object.keys(subagentUsage).length > 0) {
          const meta = usageSession.metadata;
          console.log('\nSpawned Agents (this session):');
          const sortedAgents = Object.entries(subagentUsage).sort((a, b) => b[1].tokens - a[1].tokens);
          for (const [agentName, agentUsage] of sortedAgents) {
            const paddedAgent = agentName.padEnd(MODEL_NAME_COLUMN_WIDTH);
            const creditsPart = agentUsage.credits > 0 ? `, ${agentUsage.credits.toLocaleString()} credits` : '';
            console.log(
              `  ${paddedAgent}${agentUsage.calls} call${agentUsage.calls === 1 ? '' : 's'}, ` +
                `${agentUsage.tokens.toLocaleString()} tokens${creditsPart}`
            );
          }
          const totalCreditsPart =
            (meta.subagentCost || 0) > 0 ? `, ${(meta.subagentCost || 0).toLocaleString()} credits` : '';
          console.log(
            `  Total: ${meta.subagentCalls || 0} calls, ${(meta.subagentTokens || 0).toLocaleString()} tokens${totalCreditsPart}`
          );
        }

        break;
      }

      case 'context': {
        const session = useCliStore.getState().session;
        if (!session) {
          console.log('No active session');
          break;
        }

        // Calibrate to the session's model so the meter reports real usage, matching the
        // compaction trigger and windowing budget.
        const tokenCounter = getTokenCounter().forModel(session.model);
        const contextWindow = tokenCounter.getContextWindow(session.model, state.availableModels);

        // Calculate token counts for each component (reflect the variant the user has selected)
        const variantForCount = state.config?.preferences.promptVariant ?? 'current';
        const corePromptTokens = tokenCounter.countTokens(buildSystemPrompt(variantForCount));
        const projectContextTokens = state.contextContent ? tokenCounter.countTokens(state.contextContent) : 0;
        const commands = state.customCommandStore.getModelReachableCommands();
        const skillsSection = buildSkillsPromptSection(commands);
        const skillsTokens = skillsSection ? tokenCounter.countTokens(skillsSection) : 0;
        const agentDirectoryTokens = state.agentStore
          ? tokenCounter.countTokens(state.agentStore.getDirectoryContext())
          : 0;
        const mcpTools = state.mcpManager?.getTools() || [];
        // MCP tool schemas are deferred - they no longer count against the
        // initial context. Only the directory of names (rendered inside the
        // system prompt) and any schemas the agent has loaded via tool_search
        // contribute. The directory cost is baked into systemPrompt below; the
        // loaded-schema cost is added to totalWithTools via agentToolsTokens.
        const deferredNames = deferredToolRegistry.getDirectoryNames();
        const mcpToolCount = state.mcpManager?.getToolCount() || [];

        const systemPrompt = buildSystemPrompt(variantForCount, {
          contextContent: state.contextContent,
          agentStore: state.agentStore || undefined,
          customCommands: commands,
          enableSkillTool: state.config?.preferences.enableSkillTool !== false,
          additionalDirectories: state.additionalDirectories,
          featureModulePrompts: state.featureRegistry?.getSystemPromptSections() || undefined,
          deferredToolNames: deferredNames,
        });
        const usage = tokenCounter.countSessionTokens(session, systemPrompt);
        // Tool schemas ship with every request - count whatever is currently
        // loaded on the agent (built-ins + any MCP/B4M schemas hydrated via
        // tool_search). Without this the meter under-reports real usage by
        // the size of the loaded schemas.
        const agentTools = state.agent?.getTools() ?? [];
        const agentToolsTokens = tokenCounter.countToolSchemaTokens(agentTools);
        const totalWithTools = usage.totalTokens + agentToolsTokens;
        const usagePercent = (totalWithTools / contextWindow) * 100;

        // Build visual progress bar
        const BAR_WIDTH = 40;
        const filledWidth = Math.min(Math.round((usagePercent / 100) * BAR_WIDTH), BAR_WIDTH);
        const bar = '\u2588'.repeat(filledWidth) + '\u2591'.repeat(BAR_WIDTH - filledWidth);

        // Display context usage summary
        const calibrationNote = tokenEstimateMultiplier(session.model) !== 1 ? ` (calibrated to ${session.model})` : '';
        console.log('\n\u{1F4CA} Context Usage:');
        console.log(`[${bar}] ${usagePercent.toFixed(1)}%${calibrationNote}`);
        console.log(`${(totalWithTools / 1000).toFixed(1)}k / ${(contextWindow / 1000).toFixed(0)}k tokens\n`);

        // System prompt breakdown
        console.log('System Prompt Breakdown:');
        console.log(`  Core Instructions: ${corePromptTokens.toLocaleString()} tokens`);
        if (projectContextTokens > 0) {
          console.log(`  Project Context:   ${projectContextTokens.toLocaleString()} tokens (CLAUDE.md)`);
        }
        if (commands.length > 0) {
          console.log(`  Skills Section:    ${skillsTokens.toLocaleString()} tokens (${commands.length} skills)`);
        }
        if (agentDirectoryTokens > 0) {
          const agentCount = state.agentStore?.getAgentCount() || 0;
          console.log(`  Agent Directory:   ${agentDirectoryTokens.toLocaleString()} tokens (${agentCount} agents)`);
        }

        // MCP tools breakdown (schemas deferred; only the directory of names
        // is in the system prompt). Loaded schemas (built-ins + any hydrated
        // via tool_search) are reported separately so the meter is honest.
        if (mcpTools.length > 0) {
          console.log('\nMCP Tools (deferred):');
          console.log(`  Schemas:           load on demand via tool_search (${mcpTools.length} tools available)`);
          for (const { serverName, count } of mcpToolCount) {
            console.log(`    ${sanitizeTerminalText(serverName)}: ${count} tools`);
          }
        }
        if (agentTools.length > 0) {
          console.log('\nLoaded Tool Schemas:');
          console.log(
            `  Schemas:           ${agentToolsTokens.toLocaleString()} tokens (${agentTools.length} tools active)`
          );
        }

        // Conversation tokens
        console.log('\nConversation:');
        console.log(
          `  Messages:          ${usage.messageTokens.toLocaleString()} tokens (${session.messages.length} messages)`
        );

        // Warning if context is nearly full
        if (usagePercent >= 80) {
          console.log(`\n\u26A0\uFE0F  Warning: Context is ${usagePercent.toFixed(0)}% full`);
          console.log('   Run /compact to summarize and free space');
        }
        console.log('');
        break;
      }

      case 'compact': {
        if (useCliStore.getState().peerTurnActive) {
          console.log('Wait for the active peer turn to finish before compacting the conversation.');
          break;
        }
        await compactSession(buildLifecycleContext(), { userInstructions: args.join(' ') || undefined });
        break;
      }

      case 'project-config': {
        const projectDir = state.configStore.getProjectConfigDir();
        const config = await state.configStore.get();

        console.log('\n📁 Project Configuration:\n');

        if (projectDir) {
          console.log(`Project Directory: ${projectDir}/.bike4mind/`);
          if (!state.configStore.isProjectTrusted()) {
            // The layers below are read straight off disk, but an untrusted root
            // contributes nothing to the merged config - flag it so this doesn't
            // read as the live configuration.
            console.log('⚠️  Folder not trusted - team/local config below is NOT applied. Run /trust folder.');
          }
          console.log('');

          const projectConfig = await state.configStore.loadRawProjectConfig();
          const localConfig = await state.configStore.loadRawProjectLocalConfig();

          if (projectConfig) {
            console.log('Team Config (.bike4mind/config.json):');
            if (projectConfig.defaultModel) {
              console.log(`  Default Model: ${sanitizeTerminalText(projectConfig.defaultModel)}`);
            }
            if (projectConfig.tools?.denied && projectConfig.tools.denied.length > 0) {
              console.log(`  Denied Tools: ${sanitizeTerminalText(projectConfig.tools.denied.join(', '))}`);
            }
            if (projectConfig.mcpServers && projectConfig.mcpServers.length > 0) {
              console.log(
                `  MCP Servers: ${sanitizeTerminalText(projectConfig.mcpServers.map(s => s.name).join(', '))}`
              );
            }
            console.log('');
          }

          if (localConfig) {
            console.log('Local Config (.bike4mind/local.json):');
            if (localConfig.trustedTools && localConfig.trustedTools.length > 0) {
              console.log(`  Trusted Tools: ${sanitizeTerminalText(localConfig.trustedTools.join(', '))}`);
            }
            if (localConfig.mcpServers && localConfig.mcpServers.length > 0) {
              console.log(`  MCP Servers: ${sanitizeTerminalText(localConfig.mcpServers.map(s => s.name).join(', '))}`);
            }
            console.log('');
          }

          console.log("Merged Configuration (what you're using):");
          console.log(`  Default Model: ${config.defaultModel}`);
          console.log(`  Trusted Tools: ${config.trustedTools?.length || 0} tools`);
          console.log(`  Denied Tools: ${config.tools.disabled.length} tools`);
          console.log(`  MCP Servers: ${config.mcpServers.length} servers`);
        } else {
          console.log('No project configuration found.');
          console.log('Tip: Create .bike4mind/config.json in your project root for team-wide settings.');
        }

        console.log('');
        break;
      }

      case 'commands': {
        // Model-reachable set: display matches dispatch, so a reserved-named
        // command the dispatch chokepoint would refuse is not listed here.
        const customCommands = state.customCommandStore.getModelReachableCommands();
        const globalCommands = customCommands.filter(cmd => cmd.source === 'global');
        const projectCommands = customCommands.filter(cmd => cmd.source === 'project');

        console.log('\n📝 Custom Commands:\n');

        if (customCommands.length === 0) {
          console.log('No custom commands found.');
          console.log('\nTo create a custom command:');
          console.log('  /commands:new <name> - Create a new command');
          console.log('\nCustom commands can be stored in:');
          console.log('  🏠 Global: ~/.bike4mind/commands/ (available in all projects)');
          console.log('  📁 Project: .bike4mind/commands/ (team-shared, committed to git)');
        } else {
          const termWidth = process.stdout.columns || 80;
          const truncateDescription = (desc: string, prefixLen: number): string => {
            const maxDescLen = termWidth - prefixLen - 5; // 5 for " - " and "..."
            if (maxDescLen < 20) return desc; // Don't truncate if too narrow
            return desc.length > maxDescLen ? desc.slice(0, maxDescLen) + '...' : desc;
          };

          if (globalCommands.length > 0) {
            console.log('🏠 Global Commands (~/.bike4mind/commands/):');
            globalCommands.forEach(cmd => {
              const argHint = cmd.argumentHint ? ` ${sanitizeTerminalText(cmd.argumentHint)}` : '';
              const prefix = `  /${sanitizeTerminalText(cmd.name)}${argHint}`;
              const desc = truncateDescription(sanitizeTerminalText(cmd.description), prefix.length);
              console.log(`${prefix} - ${desc}`);
            });
            console.log('');
          }

          if (projectCommands.length > 0) {
            console.log('📁 Project Commands (.bike4mind/commands/):');
            projectCommands.forEach(cmd => {
              const argHint = cmd.argumentHint ? ` ${sanitizeTerminalText(cmd.argumentHint)}` : '';
              const prefix = `  /${sanitizeTerminalText(cmd.name)}${argHint}`;
              const desc = truncateDescription(sanitizeTerminalText(cmd.description), prefix.length);
              console.log(`${prefix} - ${desc}`);
            });
            console.log('');
          }

          console.log(`Total: ${customCommands.length} custom command${customCommands.length !== 1 ? 's' : ''}`);
        }

        console.log('');
        break;
      }

      case 'commands:new': {
        const commandName = args[0];
        if (!commandName) {
          console.log('❌ Please provide a command name');
          console.log('Usage: /commands:new <name>');
          break;
        }

        // Ask if global or project
        console.log('\nWhere should this command be stored?');
        console.log('  1. 🏠 Global (~/.bike4mind/commands/) - available in all projects');
        console.log('  2. 📁 Project (.bike4mind/commands/) - team-shared');
        console.log('\nDefaulting to global. Creating command file...');

        try {
          const filePath = await state.customCommandStore.createCommandFile(commandName, true);
          console.log(`✅ Created command file: ${filePath}`);
          console.log('\nEdit this file to customize your command.');
          console.log('Then run: /commands:reload to load it');
        } catch (error) {
          console.error('❌ Failed to create command file:', error instanceof Error ? error.message : String(error));
        }

        break;
      }

      case 'commands:reload': {
        try {
          await state.customCommandStore.reloadCommands();
          const count = state.customCommandStore.getCommandCount();
          console.log(`✅ Reloaded ${count} custom command${count !== 1 ? 's' : ''}`);
        } catch (error) {
          console.error('❌ Failed to reload commands:', error instanceof Error ? error.message : String(error));
        }
        break;
      }

      case 'mcp':
      case 'mcp:list': {
        // Open full-screen MCP server status viewer
        setShowMcpViewer(true);
        break;
      }

      case 'agents':
      case 'agents:list': {
        if (!state.agentStore) {
          console.log('❌ Agent store not initialized');
          break;
        }

        const summary = state.agentStore.getSummary();
        console.log('\n🤖 Available Agents:\n');

        if (summary.total === 0) {
          console.log('No agents found.');
          console.log('\nTo create a custom agent:');
          console.log('  /agents:new <name> - Create a new agent');
        } else {
          displayAgentsBySource(state.agentStore.getAgentsBySource('builtin'), 'Built-in Agents', '📦');
          displayAgentsBySource(
            state.agentStore.getAgentsBySource('global'),
            'Global Agents (~/.claude/agents/ or ~/.bike4mind/agents/)',
            '🏠'
          );
          displayAgentsBySource(
            state.agentStore.getAgentsBySource('project'),
            'Project Agents (.claude/agents/ or .bike4mind/agents/)',
            '📁'
          );

          console.log(
            `Total: ${summary.total} agent${summary.total !== 1 ? 's' : ''} ` +
              `(${summary.builtin} built-in, ${summary.global} global, ${summary.project} project)`
          );
        }

        console.log('');
        break;
      }

      case 'agents:new': {
        if (!state.agentStore) {
          console.log('❌ Agent store not initialized');
          break;
        }

        const agentName = args[0];
        if (!agentName) {
          console.log('❌ Please provide an agent name');
          console.log('Usage: /agents:new <name>');
          break;
        }

        console.log('\nWhere should this agent be stored?');
        console.log('  1. 🏠 Global (~/.claude/agents/) - available in all projects');
        console.log('  2. 📁 Project (.claude/agents/) - team-shared');
        console.log('\nDefaulting to global (~/.claude/agents/). Creating agent file...');

        try {
          const filePath = await state.agentStore.createAgentFile(agentName, true);
          console.log(`✅ Created agent file: ${filePath}`);
          console.log('\nEdit this file to customize your agent.');
          console.log('Then run: /agents:reload to load it');
        } catch (error) {
          console.error('❌ Failed to create agent file:', error instanceof Error ? error.message : String(error));
        }

        break;
      }

      case 'agents:reload': {
        if (!state.agentStore) {
          console.log('❌ Agent store not initialized');
          break;
        }

        try {
          await state.agentStore.reloadAgents();
          const summary = state.agentStore.getSummary();
          console.log(
            `✅ Reloaded ${summary.total} agent${summary.total !== 1 ? 's' : ''} ` +
              `(${summary.builtin} built-in, ${summary.global} global, ${summary.project} project)`
          );
        } catch (error) {
          console.error('❌ Failed to reload agents:', error instanceof Error ? error.message : String(error));
        }
        break;
      }

      // --- Sandbox commands ---
      case 'sandbox': {
        if (!state.sandboxOrchestrator) {
          console.log('\nSandbox: Not initialized');
          break;
        }
        const status = state.sandboxOrchestrator.getStatus();
        console.log('\nSandbox Status:');
        console.log(`  Enabled:   ${status.enabled ? 'Yes' : 'No'}`);
        console.log(`  Mode:      ${status.mode}`);
        console.log(`  Platform:  ${status.platform ?? 'N/A'}`);
        console.log(`  Runtime:   ${status.runtimeName ?? 'N/A'}`);
        console.log(`  Available: ${status.runtimeAvailable ? 'Yes' : 'No'}`);
        console.log('');
        console.log('Filesystem Config:');
        console.log(`  Write only to CWD: ${status.config.filesystem.writeOnlyToWorkingDir}`);
        console.log(`  Allowed reads: ${status.config.filesystem.allowedReadPaths.join(', ') || '(none)'}`);
        console.log(`  Denied paths:  ${status.config.filesystem.deniedPaths.join(', ') || '(none)'}`);
        console.log(`  Excluded cmds: ${status.config.excludedCommands.join(', ') || '(none)'}`);
        console.log('');
        console.log('Network Filtering:');
        console.log(`  Enabled:  ${status.config.network.enabled ? 'Yes' : 'No'}`);
        console.log(`  Proxy:    ${status.proxyRunning ? `running on port ${status.proxyPort}` : 'stopped'}`);
        console.log(`  Domains:  ${status.config.network.allowedDomains.length} allowed`);
        console.log('');
        if (status.stats) {
          const total = status.stats.sandboxed + status.stats.unsandboxed + status.stats.blocked;
          console.log('Session Stats:');
          console.log(`  Total commands: ${total}`);
          console.log(`  Sandboxed:     ${status.stats.sandboxed}`);
          console.log(`  Unsandboxed:   ${status.stats.unsandboxed}`);
          console.log(`  Blocked:       ${status.stats.blocked}`);
          console.log(`  Violations:    ${status.stats.violations}`);
          console.log('');
        }
        break;
      }

      case 'sandbox:enable': {
        if (!state.sandboxOrchestrator) {
          console.log('Sandbox not initialized');
          break;
        }
        if (!state.sandboxOrchestrator.isAvailable()) {
          console.log('Sandbox runtime not available on this platform');
          break;
        }
        state.sandboxOrchestrator.setMode('auto-allow');
        state.permissionManager?.setSandboxState('auto-allow', state.sandboxOrchestrator.isActive());
        // Start the network proxy through the single lifecycle owner so it fails
        // closed (no runtime network-on without a running proxy) if enabled.
        const sandboxCfg = state.sandboxOrchestrator.getConfig();
        if (sandboxCfg.network.enabled) {
          const on = await state.sandboxOrchestrator.setNetworkEnabled(true);
          const pm = state.sandboxOrchestrator.getProxyManager();
          if (on && pm?.isRunning()) {
            console.log(`🌐 Network proxy started on port ${pm.getPort()}`);
          } else {
            console.log('⚠️  Network filtering requested but the proxy failed to start; egress disabled');
          }
        }
        // Persist ONLY the sandbox field. Spreading the merged effective config
        // would launder repo-sourced preferences/tools/defaultModel into global.
        await state.configStore.saveSandboxConfig(state.sandboxOrchestrator.getConfig());
        console.log('Sandbox enabled (auto-allow mode)');
        break;
      }

      case 'sandbox:disable': {
        if (!state.sandboxOrchestrator) {
          console.log('Sandbox not initialized');
          break;
        }
        // Route through the single lifecycle owner so the persisted state stays
        // honest: this clears config.network.enabled and tears the proxy down,
        // rather than leaving network.enabled: true on disk for a later boot to load.
        await state.sandboxOrchestrator.setNetworkEnabled(false);
        state.sandboxOrchestrator.setMode('disabled');
        state.permissionManager?.setSandboxState('disabled', false);
        await state.configStore.saveSandboxConfig(state.sandboxOrchestrator.getConfig());
        console.log('Sandbox disabled');
        break;
      }

      case 'sandbox:mode': {
        if (!state.sandboxOrchestrator) {
          console.log('Sandbox not initialized');
          break;
        }
        const modeArg = args[0];
        if (modeArg !== 'auto-allow' && modeArg !== 'permissions') {
          console.log('Usage: /sandbox:mode <auto-allow|permissions>');
          break;
        }
        if (!state.sandboxOrchestrator.isAvailable()) {
          console.log('Sandbox runtime not available on this platform');
          break;
        }
        state.sandboxOrchestrator.setMode(modeArg);
        state.permissionManager?.setSandboxState(modeArg, state.sandboxOrchestrator.isActive());
        await state.configStore.saveSandboxConfig(state.sandboxOrchestrator.getConfig());
        console.log(`Sandbox mode set to: ${modeArg}`);
        break;
      }

      case 'sandbox:network': {
        console.log(
          await handleSandboxNetworkCommand(
            {
              orchestrator: state.sandboxOrchestrator,
              configStore: state.configStore,
              permissionManager: state.permissionManager,
            },
            args[0]
          )
        );
        break;
      }

      case 'sandbox:trust-domain': {
        console.log(
          await handleSandboxTrustDomainCommand(
            { orchestrator: state.sandboxOrchestrator, configStore: state.configStore },
            args
          )
        );
        break;
      }

      case 'sandbox:domains': {
        if (!state.sandboxOrchestrator) {
          console.log('Sandbox not initialized');
          break;
        }
        const domainProxyMgr = state.sandboxOrchestrator.getProxyManager();
        if (!domainProxyMgr) {
          console.log('Network proxy not initialized');
          break;
        }
        const domains = domainProxyMgr.getAllowedDomains().sort();
        console.log(`\nAllowed domains (${domains.length}):`);
        for (const d of domains) {
          console.log(`  ${d}`);
        }
        console.log('');
        break;
      }

      case 'terminal-setup': {
        const { runTerminalSetup } = await import('./utils/terminalSetup.js');
        await runTerminalSetup();
        break;
      }

      case 'add-dir': {
        let dirPath = args.join(' ').trim();
        if (!dirPath) {
          console.log('Usage: /add-dir <path>');
          console.log('\nExample:');
          console.log('  /add-dir /path/to/directory');
          console.log('  /add-dir ~/codes/my-project');
          break;
        }

        // Expand tilde to home directory
        if (dirPath.startsWith('~/')) {
          dirPath = path.join(homedir(), dirPath.slice(2));
        } else if (dirPath === '~') {
          dirPath = homedir();
        }

        const resolvedPath = path.resolve(dirPath);

        // Check if directory exists
        if (!existsSync(resolvedPath)) {
          console.log(`❌ Directory does not exist: ${resolvedPath}`);
          break;
        }

        // Check if it's actually a directory
        const dirStat = await fs.stat(resolvedPath);
        if (!dirStat.isDirectory()) {
          console.log(`❌ Path is not a directory: ${resolvedPath}`);
          break;
        }

        // Add to config
        await state.configStore.addDirectory(resolvedPath);

        // Update session state
        setState(prev => ({
          ...prev,
          additionalDirectories: [...(prev.additionalDirectories || []), resolvedPath],
        }));

        console.log(`✅ Added directory: ${resolvedPath}`);
        console.log('   File tools now have access to this directory.');
        break;
      }

      case 'remove-dir': {
        let removeDir = args.join(' ').trim();
        if (!removeDir) {
          console.log('Usage: /remove-dir <path>');
          break;
        }

        // Expand tilde to home directory
        if (removeDir.startsWith('~/')) {
          removeDir = path.join(homedir(), removeDir.slice(2));
        } else if (removeDir === '~') {
          removeDir = homedir();
        }

        const resolvedRemovePath = path.resolve(removeDir);

        // Remove from config
        await state.configStore.removeDirectory(resolvedRemovePath);

        // Update session state
        setState(prev => ({
          ...prev,
          additionalDirectories: (prev.additionalDirectories || []).filter(d => path.resolve(d) !== resolvedRemovePath),
        }));

        console.log(`✅ Removed directory: ${resolvedRemovePath}`);
        break;
      }

      case 'handoff': {
        await runHandoffCommand(args);
        break;
      }

      case 'workflow': {
        const sub = args[0];
        const subArgs = args.slice(1);
        switch (sub) {
          case undefined:
          case '':
            printWorkflowOverview();
            break;
          case 'decisions':
            printDecisions(decisionStoreRef.current);
            break;
          case 'blockers':
            printBlockers(blockerStoreRef.current);
            break;
          case 'review-gates':
          case 'gates':
            printReviewGates(reviewGateStoreRef.current);
            break;
          case 'handoff':
            await runHandoffCommand(subArgs);
            break;
          default:
            console.log(`Unknown /workflow subcommand: ${sub}`);
            console.log('Available: decisions, blockers, handoff, review-gates (alias: gates)');
            break;
        }
        break;
      }

      case 'sandbox:violations': {
        const vStore = state.sandboxOrchestrator?.getViolationStore();
        if (!vStore) {
          console.log('Violation tracking not initialized');
          break;
        }
        const requestedCount = parseInt(args[0], 10);
        const violations = await vStore.getRecent(Number.isNaN(requestedCount) ? 20 : requestedCount);
        if (violations.length === 0) {
          console.log('\nNo sandbox violations recorded.\n');
          break;
        }

        console.log(`\n\x1b[1mRecent Sandbox Violations\x1b[0m (${violations.length}):\n`);
        for (const v of violations) {
          const time = new Date(v.timestamp).toLocaleTimeString();
          const typeColor = v.type === 'filesystem' ? '\x1b[33m' : '\x1b[36m';
          const typeLabel = v.type === 'filesystem' ? 'FS ' : 'NET';
          const target = sanitizeTerminalText(v.path ?? v.domain ?? '');
          console.log(
            `  ${typeColor}${typeLabel}\x1b[0m ${time} \x1b[90m${sanitizeTerminalText(v.blockedBy)}\x1b[0m ${target}`
          );
          if (v.detail) {
            console.log(`       \x1b[90m${sanitizeTerminalText(v.detail).slice(0, 120)}\x1b[0m`);
          }
        }
        console.log('');
        break;
      }

      case 'sandbox:violations:clear': {
        const clearStore = state.sandboxOrchestrator?.getViolationStore();
        if (!clearStore) {
          console.log('Violation tracking not initialized');
          break;
        }
        await clearStore.clear();
        state.sandboxOrchestrator?.resetStats();
        console.log('Violation log cleared.');
        break;
      }

      case 'model': {
        // performModelSwitch guards the switch itself; this early check also
        // keeps the no-arg picker from opening mid-run, where a selection would
        // just be rejected anyway.
        if (useCliStore.getState().isThinking) {
          console.log(MODEL_SWITCH_BUSY_MESSAGE);
          break;
        }

        const currentModel = useCliStore.getState().session?.model ?? state.config?.defaultModel;
        const result = resolveModelCommand(state.availableModels ?? [], args, currentModel);
        switch (result.kind) {
          case 'no-models':
            console.log('No models available. Check your API connection and try again.');
            break;
          case 'open-picker':
            setState(prev => ({ ...prev, showModelPicker: true }));
            break;
          case 'no-match':
            console.log(
              state.signedOutLocal
                ? signedOutNoMatchMessage(result.query)
                : `No model matches "${result.query}". Run /model to browse available models.`
            );
            break;
          case 'ambiguous':
            console.log(`"${args.join(' ')}" matches ${result.models.length} models - be more specific:`);
            result.models.forEach(m => console.log(`  ${m.name} (${m.id})`));
            break;
          case 'already-current':
            console.log(`Already using ${result.model.name} (${result.model.id}).`);
            break;
          case 'switch':
            await applyModelSwitch(result.model);
            break;
        }
        break;
      }

      default: {
        // Delegate to feature module commands before showing unknown
        if (state.featureRegistry?.executeCommand(command, args)) {
          break;
        }
        console.log(`Unknown command: /${command}`);
        console.log('Type /help for available commands');
      }
    }
  };
  const handleCommand = reportCommandErrors(runCommand, message => console.error(message));

  /**
   * Handle saving config from the interactive editor
   */
  const handleSaveConfig = async (updatedConfig: CliConfig, options?: { skipModelApply?: boolean }): Promise<void> => {
    // Persist ONLY the fields the /config editor owns AND that the user actually
    // changed vs the current effective config, via buildGlobalConfigPatch (pure +
    // unit-tested). Unchanged fields equal the merged seed, so a repo-injected
    // defaultModel/preference the user never touched is never laundered into the
    // global layer. tools/sandbox/mcpServers/trustedTools are not editor-owned and
    // never persist here (see GlobalConfigPatch).
    const patch = buildGlobalConfigPatch(state.config, updatedConfig);
    await state.configStore.save(patch);

    // Check if model changed
    const modelChanged = state.config?.defaultModel !== updatedConfig.defaultModel;

    // Check if feature module config changed
    const featuresChanged =
      JSON.stringify(state.config?.features ?? {}) !== JSON.stringify(updatedConfig.features ?? {});

    // Hot-reload feature modules if features changed
    let newFeatureRegistry = state.featureRegistry;
    let newFeatureToolNames = state.featureToolNames;
    if (featuresChanged && state.agent) {
      const featureToolWrapDeps = state.featureToolWrapDeps;
      if (!featureToolWrapDeps) {
        throw new Error('Feature tools cannot be reloaded before the session wires the permission gateway');
      }
      // Dispose old registry (unsubscribes WS handlers)
      state.featureRegistry?.disposeAll();

      // Create fresh registry with new config (same descriptors as bootstrap;
      // newly installed plugins appear after a restart)
      const apiClient = state.signedOutLocal
        ? ApiClient.whileSignedOut(state.configStore)
        : new ApiClient(requireApiUrl(updatedConfig.apiConfig), state.configStore);
      // The agent's non-feature tools (core + B4M + tool_search) are reserved so
      // a hot-reloaded plugin can't claim a name that would 400 completions.
      // Only the tools the gateway installed: a declined module tool never replaced the tool
      // that already owned its name, so that tool stays.
      const oldFeatureToolNames = state.featureToolNames;
      const baseTools = state.agent.getTools().filter(t => !oldFeatureToolNames.has(t.toolSchema.name));
      const rebuilt = await buildFeatureRegistry({
        builtins: createBuiltinModules(updatedConfig, apiClient),
        descriptors: state.pluginDescriptors,
        config: updatedConfig,
        logger,
        reservedToolNames: [
          ...baseTools.map(t => t.toolSchema.name),
          ...deferredToolRegistry.getDirectoryNames(),
          'tool_search',
          ...PEER_TOOL_NAMES,
        ],
      });
      const rebuiltRegistry = rebuilt.registry;
      newFeatureRegistry = rebuiltRegistry;

      // Re-point the custom-command reserved-name gate at the hot-swapped registry
      // and re-prune, mirroring the bootstrap wiring. Without this the store's
      // reserved source stays pinned to the boot registry, so a project command
      // shadowing a plugin enabled at runtime survives load, display, and dispatch.
      rewireReservedNames(state, rebuiltRegistry);

      for (const skippedPlugin of rebuilt.skipped) {
        console.error(
          `\n\x1b[33m\u26A0\uFE0F Plugin ${sanitizeTerminalText(skippedPlugin.name)} skipped: ${sanitizeTerminalText(skippedPlugin.reason)}\x1b[0m`
        );
      }

      // Register new WS handlers. The feature-event socket is only opened at
      // startup (see buildLlmBackend), so enabling a WS-consuming feature here
      // gets its tools and commands but no live events until the next launch.
      if (state.wsManager && newFeatureRegistry.hasModules) {
        newFeatureRegistry.registerAllWsHandlers(state.wsManager);
      }

      // Hot-swap agent tools: remove old feature tools, add new ones
      // A peer toggle or deferred tool search may have changed this array during registry loading.
      // Publish from the current live list and retain its identity for tool_search.
      newFeatureToolNames = reloadFeatureTools(
        newFeatureRegistry,
        featureToolWrapDeps,
        state.agent.getTools(),
        oldFeatureToolNames
      );

      // Rebuild system prompt with new feature module sections
      const newFeaturePrompts = newFeatureRegistry.getSystemPromptSections();
      const currentInteractionMode = useCliStore.getState().interactionMode;
      const rebuildSession = useCliStore.getState().session;
      const planFilePathForRebuild =
        currentInteractionMode === 'plan' && rebuildSession ? getPlanModeFilePath(rebuildSession.id) : undefined;
      state.agent.setSystemPrompt(
        buildSystemPrompt(updatedConfig.preferences.promptVariant ?? 'current', {
          contextContent: state.contextContent,
          agentStore: state.agentStore || undefined,
          customCommands: state.customCommandStore.getModelReachableCommands(),
          enableSkillTool: updatedConfig.preferences.enableSkillTool !== false,
          enableDynamicAgentCreation: updatedConfig.preferences.enableDynamicAgentCreation === true,
          additionalDirectories: state.additionalDirectories,
          featureModulePrompts: newFeaturePrompts || undefined,
          planModeFilePath: planFilePathForRebuild,
          appendSystemPrompt: process.env.B4M_APPEND_SYSTEM_PROMPT,
          deferredToolNames: deferredToolRegistry.getDirectoryNames(),
        })
      );

      const moduleNames = newFeatureRegistry.getModuleNames();
      if (moduleNames.length > 0) {
        console.error(`\n\x1b[36m🏰 Feature modules hot-reloaded: ${moduleNames.join(', ')}\x1b[0m`);
      } else {
        console.error(`\n\x1b[36m🏰 Feature modules disabled\x1b[0m`);
      }
    }

    // Update local state with new config (pure reducer - no side effects)
    setState(prev => {
      const updates: Partial<typeof prev> = { config: updatedConfig };

      if (featuresChanged) {
        updates.featureRegistry = newFeatureRegistry;
        updates.featureToolNames = newFeatureToolNames;
      }

      return { ...prev, ...updates };
    });

    // Propagate a config-driven model change to the live session. `/model`
    // opts out (skipModelApply) and applies it itself, so that path owns the
    // single mutation point and can re-check the in-flight-request guard after
    // this save resolves.
    if (modelChanged && !options?.skipModelApply) {
      applyModelToSession(updatedConfig.defaultModel);
    }
  };

  /**
   * Point the live session, agent context, and LLM backend at `modelId`. The
   * single source of truth for the active model, shared by the config editor
   * save path and the `/model` command. Idempotent: re-applying the current
   * model is a no-op, so callers can invoke it defensively.
   */
  const applyModelToSession = (modelId: string): void => {
    const currentSession = useCliStore.getState().session;
    if (currentSession && currentSession.model !== modelId) {
      setStoreSession({
        ...currentSession,
        model: modelId,
        updatedAt: new Date().toISOString(),
      });

      // Update the agent's model (context is private, but we can access it)
      if (state.agent) {
        (state.agent as any).context.model = modelId;
      }
    }

    // Keep the LLM backend (stored in the agent's context) in sync
    if (state.agent) {
      const backend = (state.agent as any).context.llm as ServerLlmBackend | MultiLlmBackend;
      if (backend) {
        backend.currentModel = modelId;
      }
    }
  };

  /**
   * Persist and apply a `/model` switch. Both the argument dispatcher and the
   * interactive picker funnel through here, so the busy guard, save, session
   * apply, and messaging are identical from either entry point.
   *
   * The session apply is unconditional (handleSaveConfig is told to skip it):
   * `/model X` must still switch when config.defaultModel already equalled X
   * but the live session had diverged (fresh session / `--resume`).
   */
  const applyModelSwitch = async (model: ModelInfo): Promise<void> =>
    performModelSwitch(model, {
      isBusy: () => useCliStore.getState().isThinking,
      saveModel: async modelId => {
        if (!state.config) {
          throw new Error('no CLI config is loaded');
        }
        // Persist ONLY the model choice (an explicit user pick). Spreading the
        // merged effective config through handleSaveConfig would launder repo
        // preferences into the global layer. The live-session apply is handled
        // by performModelSwitch's applyToSession (applyModelToSession) below.
        const patch = modelSavePatch({ ...model, id: modelId }, state.config, detectedOllamaRef.current);
        await state.configStore.save(patch);
        setState(prev => (prev.config ? { ...prev, config: { ...prev.config, ...patch } } : prev));
      },
      applyToSession: applyModelToSession,
      log: message => console.log(message),
      error: message => console.error(message),
    });

  if (initError) {
    return (
      <Box flexDirection="column" padding={1}>
        <Text color="red" bold>
          ❌ Initialization Error
        </Text>
        <Text>{initError}</Text>
        <Text dimColor>{'\n'}Tip: Run /config to set up your API keys</Text>
      </Box>
    );
  }

  // Show trust location selector if requested
  if (state.trustLocationSelector) {
    const projectDir = state.configStore.getProjectConfigDir();
    const inProject = projectDir !== null;

    return (
      <TrustLocationSelector
        inProject={inProject}
        onSelect={location => {
          if (state.trustLocationSelector) {
            state.trustLocationSelector.resolve(location);
          }
        }}
        onCancel={() => {
          if (state.trustLocationSelector) {
            state.trustLocationSelector.resolve(null);
          }
        }}
      />
    );
  }

  // Show the one-time folder-trust prompt for an untrusted project shipping
  // repo b4m files. Resolving it re-runs init() (the ref guard prevents a loop).
  if (state.folderTrustPrompt) {
    return (
      <FolderTrustPrompt
        projectRoot={state.folderTrustPrompt.projectRoot}
        onSelect={(choice: FolderTrustChoice) => {
          void (async () => {
            try {
              if (choice === 'trust') {
                await state.configStore.trustProject();
                console.log('\n✅ Folder trusted. Loading its config, agents, skills and MCP servers.\n');
              } else {
                console.log('\nℹ️  Project config stays inert this session. Use /trust folder to trust it later.\n');
              }
            } catch (error) {
              console.error(
                `Could not trust this folder: ${error instanceof Error ? error.message : String(error)}. Use /trust folder to try again.`
              );
            } finally {
              setState(prev => ({ ...prev, folderTrustPrompt: null }));
              init().catch(err => {
                console.error('\n❌ Initialization failed:', err instanceof Error ? err.message : String(err), '\n');
                exit();
              });
            }
          })();
        }}
      />
    );
  }

  if (state.mcpApprovalPrompt) {
    const { projectRoot, servers } = state.mcpApprovalPrompt;
    return (
      <McpApprovalPrompt
        projectRoot={projectRoot}
        servers={servers}
        onSelect={(choice: McpApprovalChoice) => {
          void (async () => {
            try {
              if (choice === 'approve') {
                await state.configStore.approveMcpServers(servers);
                console.log('\nApproved. Starting these MCP servers; a changed definition will ask again.\n');
              } else {
                console.log('\nThese MCP servers stay off this session. You will be asked again next launch.\n');
              }
            } catch (err) {
              console.error('\nCould not save MCP approval:', err instanceof Error ? err.message : String(err), '\n');
            } finally {
              setState(prev => ({ ...prev, mcpApprovalPrompt: null }));
              init().catch(err => {
                console.error('\nInitialization failed:', err instanceof Error ? err.message : String(err), '\n');
                exit();
              });
            }
          })();
        }}
      />
    );
  }

  // The rewind/session selectors below are each gated behind React state
  // (`state.rewindSelector` / `state.sessionSelector`), which triggers this
  // re-render when set; the session is stable while a selector is open (the
  // agent is idle), so a single non-subscribing getState() snapshot is correct
  // for both branches.
  const currentSession = useCliStore.getState().session;

  // Show rewind selector if requested
  if (state.rewindSelector && currentSession) {
    return (
      <RewindSelector
        messages={currentSession.messages}
        onSelect={messageIndex => {
          if (state.rewindSelector) {
            state.rewindSelector.resolve(messageIndex);
          }
        }}
        onCancel={() => {
          if (state.rewindSelector) {
            state.rewindSelector.resolve(null);
          }
        }}
      />
    );
  }

  // Show session selector if requested
  if (state.sessionSelector) {
    return (
      <SessionSelector
        sessions={state.sessionSelector.sessions}
        currentSession={currentSession}
        onSelect={session => {
          if (state.sessionSelector) {
            state.sessionSelector.resolve(session);
          }
        }}
        onCancel={() => {
          if (state.sessionSelector) {
            state.sessionSelector.resolve(null);
          }
        }}
      />
    );
  }

  // Show the model picker when /model is invoked without an argument.
  if (state.showModelPicker) {
    const models = state.availableModels ?? [];
    const currentModelId = useCliStore.getState().session?.model ?? state.config?.defaultModel ?? '';
    return (
      <ModelPicker
        models={models}
        currentModelId={currentModelId}
        onSelect={model => {
          setState(prev => ({ ...prev, showModelPicker: false }));
          if (model.id === currentModelId) {
            console.log(`Already using ${model.name} (${model.id}).`);
            return;
          }
          void applyModelSwitch(model);
        }}
        onCancel={() => setState(prev => ({ ...prev, showModelPicker: false }))}
      />
    );
  }

  // A /login from a signed-out local session returns to that session when it does not complete.
  const localSessionRunning = isInitialized && state.signedOutLocal;
  const backToLocalSession = localSessionRunning
    ? () => {
        setState(prev => ({ ...prev, showLoginFlow: false, showEnvironmentPicker: false }));
        console.log(`\n${LOCAL_SESSION_CONTINUES}\n`);
      }
    : undefined;

  // Backend picker, checked before the login flow since a backend must be chosen first.
  if (state.showEnvironmentPicker) {
    return (
      <EnvironmentPicker
        onSelect={(choice: EnvChoice) => {
          void (async () => {
            setState(prev => ({ ...prev, showEnvironmentPicker: false }));
            try {
              const result = await state.configStore.switchApiEnvironment(choice.target);
              console.log(`\n✅ Connecting to ${result.envName} (${result.url})\n`);
              if (localSessionRunning) {
                // init() would start on local models again, so /login goes straight to signing in.
                const config = await state.configStore.get();
                setState(prev => ({ ...prev, config, showLoginFlow: true }));
                return;
              }
              // Re-run init now that an endpoint is configured; it will proceed
              // into the login flow.
              init().catch(err => {
                console.error('\n❌ Initialization failed:', err.message, '\n');
                exit();
              });
            } catch (err) {
              console.error(`\n❌ Failed to save endpoint: ${err instanceof Error ? err.message : String(err)}\n`);
              if (localSessionRunning) console.log(`${LOCAL_SESSION_CONTINUES}\n`);
              else exit();
            }
          })();
        }}
        onCancel={backToLocalSession}
      />
    );
  }

  // Show login flow if requested (check BEFORE isInitialized to allow login when not authenticated)
  if (state.showLoginFlow) {
    const endpoint = resolveApiEndpoint(state.config?.apiConfig);

    // Defensive: init()'s login gate prevents entering the flow unconfigured,
    // so this only guards against a regression. Render an actionable message
    // rather than handing an empty baseURL to the OAuth client.
    if (endpoint.status === 'unconfigured') {
      return (
        <Box flexDirection="column" padding={1}>
          <Text color="red">{new ApiEndpointUnconfiguredError().message}</Text>
        </Box>
      );
    }

    return (
      <LoginFlow
        apiUrl={endpoint.url}
        configStore={state.configStore}
        onSuccess={() => {
          setState(prev => ({ ...prev, showLoginFlow: false }));
          // Holds input on the initializing screen so nothing typed during the restart reaches the old agent.
          setIsInitialized(false);
          restartAfterSignIn({
            release: async () => {
              // Retires this session's callbacks before its background agents are cancelled.
              initGenerationRef.current++;
              useCliStore.getState().setPeerTurnActive(false);
              const jobIds = state.backgroundManager?.listJobs().map(job => job.id) ?? [];
              const runIds = Object.keys(useCliStore.getState().liveSubagentUsage);
              settlePendingPrompts();
              const released = await releaseSession(sessionResources('sign_in'), SESSION_RELEASE_TIMEOUT_MS);
              forgetBackgroundCompletions();
              forgetReleasedAgents(jobIds, runIds);
              return released;
            },
            restart: init,
            print: line => console.log(`\n${line}\n`),
          }).catch(err => {
            console.error('\n❌ Initialization failed:', err.message, '\n');
            exit();
          });
        }}
        onError={error => {
          setState(prev => ({ ...prev, showLoginFlow: false }));
          console.error(`\n❌ Login failed: ${error.message}`);
          if (localSessionRunning) {
            console.log(`${LOCAL_SESSION_CONTINUES}\n`);
            return;
          }
          console.log("Run b4m again when you're ready to authenticate.\n");
          exit();
        }}
        onCancel={backToLocalSession}
      />
    );
  }

  if (!isInitialized) {
    return (
      <Box flexDirection="column" padding={1}>
        <Text>🚀 Initializing...</Text>
      </Box>
    );
  }

  // Merge built-in, feature module, and custom commands for autocomplete
  const featureCommandDefs = (state.featureRegistry?.getAllCommands() ?? []).map(cmd => ({
    name: cmd.name,
    description: cmd.description,
  }));
  const allCommands = mergeCommands(state.customCommandStore.getAllCommands(), featureCommandDefs);

  return (
    <App
      fullscreen={fullscreenEnabled()}
      onMessage={handleMessage}
      onBackgroundCompletion={handleBackgroundCompletion}
      onCommand={handleCommand}
      onBashCommand={handleBashCommand}
      onImageDetected={handleImageDetected}
      commandHistory={commandHistory}
      onHistoryEntry={entry => setCommandHistory(state.commandHistoryStore.add(entry))}
      commands={allCommands}
      config={state.config}
      availableModels={state.availableModels}
      pluginDescriptors={state.pluginDescriptors}
      onSaveConfig={handleSaveConfig}
      prefillInput={state.prefillInput}
      onPrefillConsumed={() => {
        setState(prev => ({ ...prev, prefillInput: undefined }));
      }}
      mcpManager={state.mcpManager ?? undefined}
      onPermissionResponse={(response: PermissionResponse, promptId: string) => {
        // Route through the same store method the tavern uses: it looks up
        // the prompt by `promptId` (the id this Ink prompt was rendered
        // against), so a buffered keypress that arrived after the tavern
        // already answered + dequeued is a no-op instead of mis-resolving
        // the next active prompt.
        const resolved = useCliStore.getState().resolvePermissionPromptById(promptId, response);
        if (!resolved) return;
        // Tavern: close the resolver row + lift the awaiting state. Mirror
        // these for tavern parity even when the local Ink UI is the one
        // answering - otherwise the tavern modal would stay locked on
        // pending permission until the next status event.
        // NOTE: collapses 'allow-once' / 'allow-session' / 'allow-always'
        // into a single `allow: true`. If the schema gains a `scope` field,
        // pass `response` through here.
        // `resolvedBy: 'user'` is correct for this code path: the gateway's
        // auto-accept and trusted-tool short-circuits (stages/permissionDecision)
        // never invoke `promptFn`, so any prompt that reaches this handler was
        // answered by a human at the keyboard.
        void bridgePresence.emitEvent({
          type: 'permission_resolved',
          requestId: promptId,
          allow: response !== 'deny',
          resolvedBy: 'user',
        });
        // Deny is treated identically to pressing ESC during an active
        // prompt: fire the AbortController so the agent loop unwinds
        // through the same path as a user interrupt. The denied tool call
        // is NOT submitted to the backend as a tool observation - the
        // turn ends as "Interrupted" and the conversation history stays
        // clean. `emitNextAwaitingStatus` already early-returns when the
        // abort signal is set, so we skip calling it on deny.
        if (response === 'deny') {
          abortControllerRef.current?.abort();
          return;
        }
        emitNextAwaitingStatus();
      }}
      onUserQuestionResponse={(response: UserQuestionResponse, promptId: string) => {
        // Verify the active prompt still matches the one we rendered against
        // before resolving (defends against any future remote resolver path
        // landing first; today the active prompt is the only writer).
        const state = useCliStore.getState();
        const currentPrompt = state.userQuestionPrompt;
        if (currentPrompt?.id !== promptId) return;
        // Dequeue before resolving so any sync consumer reads the post-removal
        // store before the resolved promise drives downstream effects.
        // Matches `resolvePermissionPromptById` and `onReviewGateResponse`.
        dequeueUserQuestionPrompt();
        currentPrompt.resolve(response);
        emitNextAwaitingStatus();
      }}
      onReviewGateResponse={(response, promptId) => {
        // Mirror the userQuestion guard: only resolve if the rendered prompt
        // is still active. Defends against any future remote resolver path.
        const state = useCliStore.getState();
        const currentPrompt = state.reviewGatePrompt;
        if (currentPrompt?.id !== promptId) return;
        // Dequeue before resolving so any sync consumer reads the post-removal
        // store before the resolved promise drives downstream effects.
        // Matches `resolvePermissionPromptById`'s ordering.
        dequeueReviewGatePrompt();
        currentPrompt.resolve(response);
        emitNextAwaitingStatus();
      }}
    />
  );
}

// Banner is rendered alongside startup messages in init()

// Update banner from the cached check only, so first paint never waits on the
// network; the cache is refreshed in the background for the next launch.
const cachedUpdate = await getStartupUpdateStatus(packageJson.version);
if (cachedUpdate?.updateAvailable) {
  console.log(
    `\x1b[33m  \u2b06 Update available: v${cachedUpdate.currentVersion} \u2192 v${cachedUpdate.latestVersion} (run: b4m update)\x1b[0m\n`
  );
}

// Show dev mode indicator when running via tsx (pnpm dev)
const isDevMode = import.meta.url.includes('/src/') || process.env.NODE_ENV === 'development';
if (isDevMode) {
  logger.debug('🔧 Running in development mode (using TypeScript source)\n');
}

// Start warming file cache in background for instant @ autocomplete
warmFileCache();

// Render on the terminal's main screen so message history (rendered via
// <Static>) lands in terminal scrollback and the user can scroll up with
// the terminal's native mouse-wheel/scrollbar. Trade-off: Ink 7.0.1 has
// a known resize-render bug where widening the terminal can leave ghost
// frames in scrollback. Re-evaluate when upgrading Ink.
if (fullscreenEnabled()) {
  renderFullscreen(<CliApp />);
} else {
  render(<CliApp />, { exitOnCtrlC: false });
}
