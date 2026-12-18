import type {
  ActiveContextNotice,
  AddAttachmentsResult,
  ChatApprovalAnswer,
  BackgroundProcessInfo,
  ChatImageRef,
  ChatModelCatalog,
  ChatMoveToBackgroundResult,
  ChatQueuedMessage,
  ChatSession,
  ChatSessionMode,
  ChatSessionSummary,
  ContextBoundaryResult,
  ProjectInspection,
  RecentFolder,
  SendMessageRequest,
  SendMessageResult,
} from '@shared/chat';
import type { PlacedCodeSessionRequest, PlacedCodeSessionResult } from '@shared/ipc';
import type { TaskDecisionAnswer, UserTaskAction } from '@shared/orchestration';
import type { LocalHistoryResult, LocalHistoryState } from '@shared/history';
import type { LoopResult, LoopState } from '@shared/loop';
import { LOCAL_HOST_ID } from '@shared/hostBridge';
import type { NewSessionDefaults } from '@shared/sessionDefaults';
import type { SessionTreeDeletion } from '@shared/worktreeRemoval';
import type { SkillsScope, SkillsState } from '@shared/skills';
import { HOST_ERROR_CODES, HostRequestError, type HostParams, type HostResult } from '@shared/hostProtocol';
import { hostClient, type HostClient } from './HostClient';
import { hostForSession } from './sessionHost';

/** The Desktop-only calls the session flows need beside the host: sidebar placement and native dialogs. */
export type LocalDesktop = {
  confirmArchive: Window['b4m']['chat']['confirmArchive'];
  moveToSection: Window['b4m']['sidebar']['moveSession'];
};

export type DeleteOptions = {
  removeWorktree?: boolean;
  /** Only after showing the user what worktree cleanup discards; see session/delete. */
  allowDiscard: boolean;
};

export type FolderListing = HostResult<'fs/browse'>;

export type SessionSettingsChange = HostParams<'session/configure'>['patch'];

/** A stored image the host can resolve itself; a remote image has no copy there to attach. */
export type StoredImageRef = Exclude<ChatImageRef, { source: 'remote' }>;

function isRefusal(error: unknown): boolean {
  return error instanceof HostRequestError && error.code === HOST_ERROR_CODES.attachmentRefused;
}

/** A turn call's refusal as turn/send reports one, so a caller handles a lost host like a busy one. */
async function asTurnResult(call: Promise<SendMessageResult>): Promise<SendMessageResult> {
  try {
    return await call;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** A context command's refusal as the host reports one, so a lost host reads like a busy one. */
async function asBoundaryResult(call: Promise<ContextBoundaryResult>): Promise<ContextBoundaryResult> {
  try {
    return await call;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** A loop command's refusal as the host reports one, so a lost host reads like a refused command. */
async function asLoopResult(call: Promise<LoopResult>): Promise<LoopResult> {
  try {
    return await call;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The renderer's chat calls over the host protocol. A call about a session goes to the host that
 * session lives on (see hostForSession); a call with no session yet (a new session, a project
 * lookup, recent folders) names its host, since the caller knows which host it is working on.
 * Failures reject with HostRequestError, whose message is the host's. pickProjectDirectory is not
 * here: it is a native picker, valid only for the local host (see HostFolderPicker for the rest).
 */
/** Mirrors the host's `session/compact` limit; a longer focus hint is cut rather than refused. */
const COMPACT_FOCUS_MAX_LENGTH = 8000;

export function createHostChat(client: HostClient, local: () => LocalDesktop) {
  return {
    /** Null when the session is gone (deleted elsewhere, or a stale id). */
    async getSession(sessionId: string, viewed?: boolean): Promise<ChatSession | null> {
      const { session } = await client.request(hostForSession(sessionId), 'session/get', {
        sessionId,
        ...(viewed ? { viewed } : {}),
      });
      return session;
    },

    /** The session with the held context notices in force for it (none from a 1.2 host). */
    async readSession(
      sessionId: string,
      viewed?: boolean
    ): Promise<{ session: ChatSession | null; notices: ActiveContextNotice[] }> {
      const { session, notices } = await client.request(hostForSession(sessionId), 'session/get', {
        sessionId,
        ...(viewed ? { viewed } : {}),
      });
      return { session, notices: notices ?? [] };
    },

    /** Sidebar placement is Desktop's own, so a requested section is applied here after the host creates the session. */
    async createCodeSession(
      hostId: string,
      { sectionId, ...request }: PlacedCodeSessionRequest
    ): Promise<PlacedCodeSessionResult> {
      const result = await client.request(hostId, 'session/create', request);
      if (!result.ok || !sectionId) return result;
      try {
        return { ...result, sidebarSections: await local().moveToSection(result.session.id, sectionId) };
      } catch (cause) {
        console.warn('Could not place the new session in its section', cause);
        return { ...result, placementFailed: true };
      }
    },

    async renameSession(sessionId: string, title: string): Promise<ChatSessionSummary | null> {
      const { summary } = await client.request(hostForSession(sessionId), 'session/rename', { sessionId, title });
      return summary;
    },

    /**
     * Archives or restores at once, except a parent with sub-sessions still going: then the user
     * is asked first, and null means they cancelled or the session is unknown.
     */
    async setSessionArchived(sessionId: string, archived: boolean): Promise<ChatSessionSummary | null> {
      const hostId = hostForSession(sessionId);
      const first = await client.request(hostId, 'session/setArchived', { sessionId, archived });
      if (!first.confirmationRequired) return first.summary;
      const answer = await local().confirmArchive(first.confirmationRequired);
      if (!answer) return null;
      const { summary } = await client.request(hostId, 'session/setArchived', { sessionId, archived, ...answer });
      return summary;
    },

    async deleteSession(sessionId: string, { removeWorktree = false, allowDiscard }: DeleteOptions): Promise<void> {
      await client.request(hostForSession(sessionId), 'session/delete', { sessionId, removeWorktree, allowDiscard });
    },

    /** Nested sessions go deepest first, then the session; `error` is the first failure, after which nothing more goes. */
    deleteSessionTree(
      sessionId: string,
      nestedIds: readonly string[],
      removeWorktree: boolean,
      nestedWorktreeIds: readonly string[],
      allowDiscard?: boolean
    ): Promise<SessionTreeDeletion> {
      return client.request(hostForSession(sessionId), 'session/deleteTree', {
        sessionId,
        nestedIds: [...nestedIds],
        removeWorktree,
        nestedWorktreeIds: [...nestedWorktreeIds],
        allowDiscard,
      });
    },

    /** Resolves when the turn is accepted; the reply arrives as the session's stream events. */
    sendMessage(request: SendMessageRequest): Promise<SendMessageResult> {
      return client.request(hostForSession(request.sessionId), 'turn/send', request);
    },

    async stopReply(sessionId: string): Promise<void> {
      await client.request(hostForSession(sessionId), 'turn/stop', { sessionId });
    },

    /** Carries on a reply its budget stopped. Never rejects: a failure is `{ ok: false }`. */
    continueTurn(sessionId: string): Promise<SendMessageResult> {
      return asTurnResult(client.request(hostForSession(sessionId), 'turn/continue', { sessionId }));
    },

    /** Replaces the prompt `messageId` and what follows with `text`, then runs it. Never rejects. */
    editTurn(sessionId: string, messageId: string, text: string): Promise<SendMessageResult> {
      return asTurnResult(client.request(hostForSession(sessionId), 'turn/edit', { sessionId, messageId, text }));
    },

    /** Runs the last reply again. Never rejects. */
    regenerateTurn(sessionId: string): Promise<SendMessageResult> {
      return asTurnResult(client.request(hostForSession(sessionId), 'turn/regenerate', { sessionId }));
    },

    /** `/clear`: a boundary after which the model sees nothing earlier. Never rejects. */
    clearContext(sessionId: string): Promise<ContextBoundaryResult> {
      return asBoundaryResult(client.request(hostForSession(sessionId), 'session/clearContext', { sessionId }));
    },

    /** `/compact`: summarises the conversation and carries only the summary across. Never rejects. */
    compactContext(sessionId: string, focus?: string): Promise<ContextBoundaryResult> {
      return asBoundaryResult(
        client.request(hostForSession(sessionId), 'session/compact', {
          sessionId,
          ...(focus ? { focus: focus.slice(0, COMPACT_FOCUS_MAX_LENGTH) } : {}),
        })
      );
    },

    /** Null when the session is gone. */
    async setSessionPinned(sessionId: string, pinned: boolean): Promise<ChatSessionSummary | null> {
      try {
        const { summary } = await client.request(hostForSession(sessionId), 'session/setPinned', { sessionId, pinned });
        return summary;
      } catch (error) {
        if (error instanceof HostRequestError && error.code === HOST_ERROR_CODES.sessionNotFound) return null;
        throw error;
      }
    },

    /** The user's decision about the task the worker session `sessionId` runs; rejects with the host's reason. */
    async taskAction(sessionId: string, action: UserTaskAction): Promise<ChatSessionSummary> {
      const { summary } = await client.request(hostForSession(sessionId), 'task/action', { sessionId, action });
      return summary;
    },

    /** Applies every setting in `patch` or none; the summary as it then stands. */
    async configureSession(sessionId: string, patch: SessionSettingsChange): Promise<ChatSessionSummary> {
      try {
        const { summary } = await client.request(hostForSession(sessionId), 'session/configure', { sessionId, patch });
        return summary;
      } catch (error) {
        if (error instanceof HostRequestError && error.code === HOST_ERROR_CODES.sessionNotFound) {
          throw new Error('The conversation could not be found.');
        }
        throw error;
      }
    },

    /**
     * An image as a `data:` URL or text as text; null when the file is gone or is neither (a PDF,
     * say), which the tile shows as a plain file.
     */
    async readAttachment(sessionId: string, attachmentId: string): Promise<string | null> {
      try {
        const { content } = await client.request(hostForSession(sessionId), 'attachment/read', {
          sessionId,
          attachmentId,
        });
        return content;
      } catch (error) {
        if (isRefusal(error)) return null;
        throw error;
      }
    },

    async discardAttachment(sessionId: string, attachmentId: string): Promise<void> {
      await client.request(hostForSession(sessionId), 'attachment/discard', { sessionId, attachmentId });
    },

    /** `draftId` and `sessionId` are on one host: a draft becomes a session where it was drafted. */
    async copyDraftAttachments(draftId: string, sessionId: string, attachmentIds: readonly string[]): Promise<void> {
      await client.request(hostForSession(sessionId), 'attachment/copyDraft', {
        draftId,
        sessionId,
        attachmentIds: [...attachmentIds],
      });
    },

    /** Names its host: a remote draft may already be gone from the session directory. */
    async discardDraftAttachments(hostId: string, draftId: string): Promise<void> {
      await client.request(hostId, 'attachment/discardDraft', { draftId });
    },

    /** An image the session's host already holds (generated media or another attachment). */
    attachStoredImage(sessionId: string, ref: StoredImageRef): Promise<AddAttachmentsResult> {
      return client.request(hostForSession(sessionId), 'attachment/fromMedia', { sessionId, ref });
    },

    /** A file a reply named, resolved on the session's host inside its shared folders. */
    attachFilePath(sessionId: string, path: string): Promise<AddAttachmentsResult> {
      return client.request(hostForSession(sessionId), 'attachment/fromPath', { sessionId, path });
    },

    /**
     * Background commands of a session, running and recently finished, on the host it lives on. A
     * window reload loses the live tail but not the processes, so the panel asks on mount.
     */
    async listBackgroundProcesses(sessionId: string): Promise<BackgroundProcessInfo[]> {
      const { processes } = await client.request(hostForSession(sessionId), 'background/list', { sessionId });
      return processes;
    },

    /** The newest output of one background process, for the panel after a reload. */
    async readBackgroundOutput(sessionId: string, processId: string): Promise<string> {
      const { text } = await client.request(hostForSession(sessionId), 'background/read', { sessionId, processId });
      return text;
    },

    /**
     * Moves a command still running in the foreground to the background, by the tool call waiting
     * on it. A refusal is a result rather than a rejection; see ChatMoveToBackgroundResult.
     */
    moveCommandToBackground(sessionId: string, callId: string): Promise<ChatMoveToBackgroundResult> {
      return client.request(hostForSession(sessionId), 'background/moveToBackground', { sessionId, callId });
    },

    /** `/loop` with what followed it: a start, `stop`, `list` or `help`. Never rejects: a failure is `{ ok: false }`. */
    loopCommand(sessionId: string, command: string): Promise<LoopResult> {
      return asLoopResult(client.request(hostForSession(sessionId), 'loop/command', { sessionId, command }));
    },

    /** The session's loop on the host it lives on; null when none is running. */
    async getLoop(sessionId: string): Promise<LoopState | null> {
      const { state } = await client.request(hostForSession(sessionId), 'loop/get', { sessionId });
      return state;
    },

    async stopBackgroundProcess(sessionId: string, processId: string): Promise<void> {
      await client.request(hostForSession(sessionId), 'background/stop', { sessionId, processId });
    },

    /** `sessionId` is the session the approval belongs to, which picks the host that holds it. */
    async respondToApproval(sessionId: string, approvalId: string, answer: ChatApprovalAnswer): Promise<void> {
      await client.request(hostForSession(sessionId), 'request/respond', {
        kind: 'approval',
        requestId: approvalId,
        answer,
      });
    },

    async answerTaskDecision(sessionId: string, decisionId: string, answer: TaskDecisionAnswer): Promise<void> {
      await client.request(hostForSession(sessionId), 'request/respond', {
        kind: 'taskDecision',
        sessionId,
        decisionId,
        answer,
      });
    },

    async getQueuedMessages(sessionId: string): Promise<ChatQueuedMessage[]> {
      const { queued } = await client.request(hostForSession(sessionId), 'queue/list', { sessionId });
      return queued;
    },

    async cancelQueuedMessage(sessionId: string, queuedId: string): Promise<void> {
      await client.request(hostForSession(sessionId), 'queue/cancel', { sessionId, queuedId });
    },

    async sendQueuedMessageNow(sessionId: string, queuedId: string): Promise<void> {
      await client.request(hostForSession(sessionId), 'queue/sendNow', { sessionId, queuedId });
    },

    /** `force` skips the host's cache; `'local'` re-reads device and server models but keeps the hosted list. */
    async listModels(force?: boolean | 'local'): Promise<ChatModelCatalog> {
      const { models } = await client.request(hostForSession(), 'model/list', force === undefined ? {} : { force });
      return models;
    },

    /** What a chat synced with the web can send on; see ModelCatalog.listWebChat. */
    async listWebChatModels(force = false): Promise<ChatModelCatalog> {
      const { models } = await client.request(hostForSession(), 'model/list', { scope: 'webChat', force });
      return models;
    },

    async defaultsForNewSession(hostId: string): Promise<NewSessionDefaults> {
      const { defaults } = await client.request(hostId, 'draft/defaults');
      return defaults;
    },

    async listRecentFolders(hostId: string): Promise<RecentFolder[]> {
      const { folders } = await client.request(hostId, 'project/recent');
      return folders;
    },

    /** Forgets one folder (the folder itself is untouched) and resolves to the list that is left. */
    async removeRecentFolder(hostId: string, directory: string): Promise<RecentFolder[]> {
      const { folders } = await client.request(hostId, 'project/forgetRecent', { path: directory });
      return folders;
    },

    async inspectProject(hostId: string, directory: string): Promise<ProjectInspection> {
      const { inspection } = await client.request(hostId, 'project/inspect', { directory });
      return inspection;
    },

    /** The skills a session or draft on `hostId` can run, read from that host (`skills/list`). */
    async listSkills(hostId: string, scope: SkillsScope): Promise<SkillsState> {
      const { state } = await client.request(hostId, 'skills/list', { scope });
      return state;
    },

    async setProjectSkillsTrusted(
      hostId: string,
      scope: SkillsScope,
      trusted: boolean,
      expectedProjectDirectory: string
    ): Promise<SkillsState> {
      const { state } = await client.request(hostId, 'skills/setProjectTrusted', {
        scope,
        trusted,
        expectedProjectDirectory,
      });
      return state;
    },

    /** Makes the folder `name` inside `parent` on the host; resolves to its path. See fs/createDirectory. */
    createFolder(hostId: string, parent: string, name: string): Promise<{ path: string }> {
      return client.request(hostId, 'fs/createDirectory', { parent, name });
    },

    /**
     * Opts a session in or out of local search history, on the host it lives on. Null when nothing
     * was applied: the session is gone, or a newer change to it superseded this one.
     */
    async setSessionHistory(sessionId: string, enabled: boolean): Promise<ChatSessionSummary | null> {
      const { summary } = await client.request(hostForSession(sessionId), 'history/setForSession', {
        sessionId,
        enabled,
      });
      return summary;
    },

    /** The sidebar's search of what this computer kept searchable; see `history/search`. */
    async searchHistory(query: string): Promise<LocalHistoryResult[]> {
      const { results } = await client.request(LOCAL_HOST_ID, 'history/search', { query });
      return results;
    },

    /** The sidebar's search of one chat mode, split into message and visited-page hits. */
    searchMessages(query: string, mode: ChatSessionMode) {
      return client.request(LOCAL_HOST_ID, 'history/searchMessages', { query, mode });
    },

    /** The app-wide "search message text" preference; see `history/messageSearch`. */
    async messageSearch() {
      const { state } = await client.request(LOCAL_HOST_ID, 'history/messageSearch');
      return state;
    },

    async setMessageSearch(change: { enabled?: boolean; nudgeDismissed?: true }) {
      const { state } = await client.request(LOCAL_HOST_ID, 'history/setMessageSearch', change);
      return state;
    },

    /** Forgets this computer's search history; the sessions themselves are untouched. */
    async clearHistory(): Promise<LocalHistoryState> {
      const { state } = await client.request(LOCAL_HOST_ID, 'history/clear');
      return state;
    },

    /** The folders inside `path` on the host (its home directory when absent); see fs/browse. */
    browseFolder(hostId: string, path?: string): Promise<FolderListing> {
      return client.request(hostId, 'fs/browse', path === undefined ? {} : { path });
    },
  };
}

export type HostChat = ReturnType<typeof createHostChat>;

export const hostChat: HostChat = createHostChat(hostClient, () => ({
  confirmArchive: question => window.b4m.chat.confirmArchive(question),
  moveToSection: (sessionId, sectionId) => window.b4m.sidebar.moveSession(sessionId, sectionId),
}));
