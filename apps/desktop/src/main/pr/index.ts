import { ipcMain } from 'electron';
import type { ChatSessionSummary } from '@shared/chat';
import { isReviewerBinding, type PrBarState, type PrOption } from '@shared/pullRequest';
import { IPC_CHANNELS } from '@shared/ipc';
import type { ChatService } from '../chat/ChatService';
import type { SessionStore } from '../chat/SessionStore';
import { currentBranch } from '../chat/project/git';
import { AutoFixAttemptsPreference } from './AutoFixAttemptsPreference';
import { registerAutoFixAttemptsIpc } from './autoFixAttemptsIpc';
import { PrAutomationDefaultsPreference } from './PrAutomationDefaultsPreference';
import { registerPrAutomationDefaultsIpc } from './prAutomationDefaultsIpc';
import { runGh } from './gh';
import { PrGithub } from './github';
import { PrBindingStore } from './PrBindingStore';
import { PrMonitor, type PrMonitorLogger } from './PrMonitor';
import { ReviewStore } from './ReviewStore';
import { ReviewTracker } from './ReviewTracker';

const OPTIONS: readonly PrOption[] = ['autoFix', 'autoMerge', 'autoArchive', 'autoReview'];

export interface RegisterPullRequestsOptions {
  path: string;
  /** Where review sub-sessions' targets and GitHub's last answer are kept; see ReviewStore. */
  reviewsPath: string;
  /** Where the Settings auto-fix attempt budget is kept. */
  autoFixAttemptsPath: string;
  /** Where the Settings defaults for a new PR's automations are kept. */
  automationDefaultsPath: string;
  /** Lazy, because the service is built after this and is only needed once a session acts. */
  chat: () => ChatService;
  store: SessionStore;
  logger: PrMonitorLogger;
  send(channel: string, payload: unknown): void;
  /** Tells every client of a session summary changed outside a request, through the host protocol. */
  sessionSummary(summary: ChatSessionSummary): void;
}

/** Build the PR monitor and expose it to the renderer. */
export function registerPullRequests(options: RegisterPullRequestsOptions): PrMonitor {
  const { store, logger, send, chat, sessionSummary } = options;
  const watchedSenders = new Set<number>();
  const autoFixAttempts = new AutoFixAttemptsPreference(options.autoFixAttemptsPath);
  const automationDefaults = new PrAutomationDefaultsPreference(options.automationDefaultsPath);
  const bindings = new PrBindingStore(options.path);
  const github = new PrGithub(runGh);
  const reviews = new ReviewTracker({
    store: new ReviewStore(options.reviewsPath),
    github,
    session: async sessionId => {
      const session = await store.get(sessionId);
      if (!session) return null;
      return {
        ...(session.origin && { parentSessionId: session.origin.parentSessionId }),
        sideChat: session.origin?.kind === 'side-chat',
        createdAt: session.createdAt,
        title: session.title,
        ...(session.workerTask && { brief: session.workerTask.contract.outcome }),
        updatedAt: session.updatedAt,
        archived: session.archived === true,
        ...(session.mode === 'code' && session.project && { workingDirectory: session.project.workingDirectory }),
      };
    },
    // A PR bound for review is not one the session wrote.
    authoredBinding: async sessionId => {
      const binding = await bindings.get(sessionId);
      return binding && !isReviewerBinding(binding) && binding.source !== 'review' ? binding : null;
    },
    emit: event => send(IPC_CHANNELS.prReviewChanged, event),
    // Lazy: the monitor is built just below, and owns the pause both obey.
    pausedUntil: (): number => monitor.readsPausedUntil(),
    logger,
  });
  const monitor = new PrMonitor({
    autoFixAttempts: () => autoFixAttempts.read(),
    automationDefaults: () => automationDefaults.read(),
    store: bindings,
    github,
    reviews,
    logger,
    emit: (state: PrBarState) => send(IPC_CHANNELS.prStateChanged, state),
    emitSummary: event => send(IPC_CHANNELS.prSummaryChanged, event),
    chat: {
      isCode: async sessionId => (await store.get(sessionId))?.mode === 'code',
      project: async (sessionId, options) => {
        const session = await store.get(sessionId);
        const project = session?.mode === 'code' ? session.project : undefined;
        if (!project) return null;
        const checkedOut = () => currentBranch(project.workingDirectory).catch(() => null);
        // The recorded branch first otherwise: before a pending worktree exists, workingDirectory
        // is the repository folder, whose checkout is not this session's branch.
        const branch = options?.live
          ? ((await checkedOut()) ?? project.workspaceBranch ?? null)
          : (project.workspaceBranch ?? (await checkedOut()));
        return { workingDirectory: project.workingDirectory, branch };
      },
      archive: async sessionId => {
        const summary = await chat().setSessionArchived(sessionId, true);
        // The sidebar learns of a change it did not ask for through the summary push.
        if (summary) sessionSummary(summary);
      },
      isBusy: sessionId => chat().isSessionBusy(sessionId),
      startAutoFix: (sessionId, prompt, origin) => chat().startAutomaticTurn(sessionId, prompt, origin),
    },
  });

  void monitor.start().catch(err => logger.warn(`PR: could not load bindings: ${err}`));
  void reviews.start().catch(err => logger.warn(`REVIEW: could not load review targets: ${err}`));

  ipcMain.handle(IPC_CHANNELS.prWatch, (event, sessionId: unknown) => {
    const sender = event.sender;
    // Read now: a destroyed WebContents may no longer answer for its own id.
    const senderId = sender.id;
    // A window that goes away must stop counting as one showing its conversation.
    if (!watchedSenders.has(senderId)) {
      watchedSenders.add(senderId);
      sender.once('destroyed', () => {
        watchedSenders.delete(senderId);
        monitor.unwatch(senderId);
      });
    }
    return monitor.watch(senderId, typeof sessionId === 'string' ? sessionId : null);
  });
  ipcMain.handle(IPC_CHANNELS.prGetSummaries, () => monitor.summaries());
  ipcMain.handle(IPC_CHANNELS.prGetReviews, () => reviews.records());
  ipcMain.handle(IPC_CHANNELS.prGetState, (_event, sessionId: unknown) =>
    typeof sessionId === 'string' ? monitor.getState(sessionId) : null
  );
  ipcMain.handle(IPC_CHANNELS.prBind, (_event, sessionId: unknown, url: unknown) =>
    typeof sessionId === 'string' && typeof url === 'string'
      ? monitor.bindManual(sessionId, url)
      : { ok: false, error: 'A conversation and a URL are required.' }
  );
  ipcMain.handle(IPC_CHANNELS.prDismiss, (_event, sessionId: unknown) =>
    typeof sessionId === 'string' ? monitor.dismiss(sessionId) : { ok: true }
  );
  ipcMain.handle(IPC_CHANNELS.prRefresh, (_event, sessionId: unknown) =>
    typeof sessionId === 'string' ? monitor.refresh(sessionId) : undefined
  );
  // Coerced, not trusted: anything but an explicit `true` lands as off, which for auto-merge is
  // the direction that cannot merge anything.
  ipcMain.handle(IPC_CHANNELS.prSetOption, (_event, sessionId: unknown, option: unknown, enabled: unknown) =>
    typeof sessionId === 'string' && OPTIONS.includes(option as PrOption)
      ? monitor.setOption(sessionId, option as PrOption, enabled === true)
      : { ok: false, error: 'Unknown option.' }
  );
  registerAutoFixAttemptsIpc(ipcMain, {
    preference: autoFixAttempts,
    apply: attempts => monitor.setAutoFixAttempts(attempts),
  });
  registerPrAutomationDefaultsIpc(ipcMain, automationDefaults);
  return monitor;
}
