import type { ChatSessionSummary, ChatStreamEvent } from '@shared/chat';
import {
  CLIENT_REQUESTS_SINCE_MINOR,
  HOST_ERROR_CODES,
  hostFailure,
  hostMethods,
  hostNotification,
  hostResult,
  isHostMethod,
  type HostErrorData,
  type HostMethod,
  type HostNotification,
  type HostNotificationName,
  type HostNotificationParams,
  type HostParams,
  type HostRequest,
  type HostResponse,
  type HostResult,
} from '@shared/hostProtocol';
import { taskDecisionReplySchema } from '@shared/orchestration';
import { sessionForRenderer } from '../../main/chat/ChatService';
import { isValidSessionId } from '../../main/chat/SessionStore';
import type { HostRuntime } from '../HostRuntime';
import type { CreateDirectoryFailureReason } from '../fs/createDirectory';
import { ClientRequestRouter, type ClientPeer } from './ClientRequestRouter';
import type { HostEventSink } from '../ports';
import type { HostEventSource } from './HostEventRelay';
import type { HostControl } from './hostControl';
import { HostMethodError } from './HostMethodError';
import { hostControlHandlers, watchHostAccount } from './hostMethods';

/**
 * Methods the protocol defines that this host does not serve yet, each answered with "method not
 * found". Each one leaves this list in the change that gives HostRuntime a method to back it.
 */
export const pendingHostMethods = [] as const satisfies readonly HostMethod[];

type PendingHostMethod = (typeof pendingHostMethods)[number];
export type ServedHostMethod = Exclude<HostMethod, PendingHostMethod>;

export type HostServerRuntime = Pick<
  HostRuntime,
  | 'listSessions'
  | 'listSessionPage'
  | 'localUsage'
  | 'turnCursor'
  | 'getSession'
  | 'contextNotices'
  | 'createSession'
  | 'createCodeSession'
  | 'renameSession'
  | 'setSessionArchived'
  | 'deleteSession'
  | 'deleteSessionTree'
  | 'respondToApproval'
  | 'answerTaskDecision'
  | 'listTaskDecisions'
  | 'stopBackgroundProcess'
  | 'listBackgroundProcesses'
  | 'readBackgroundOutput'
  | 'moveToBackground'
  | 'loopCommand'
  | 'getLoop'
  | 'browseDirectory'
  | 'createDirectory'
  | 'listRecentFolders'
  | 'sendMessage'
  | 'stopReply'
  | 'sessionStatuses'
  | 'draftDefaults'
  | 'listModels'
  | 'listWebChatModels'
  | 'queuedMessages'
  | 'cancelQueued'
  | 'sendQueuedNow'
  | 'forgetRecentFolder'
  | 'inspectProject'
  | 'listSkills'
  | 'setProjectSkillsTrusted'
  | 'continueReply'
  | 'editMessage'
  | 'regenerateReply'
  | 'configureSession'
  | 'clearContext'
  | 'compactContext'
  | 'setSessionPinned'
  | 'setSessionHistory'
  | 'searchHistory'
  | 'historyState'
  | 'searchMessages'
  | 'messageSearchState'
  | 'setMessageSearch'
  | 'hasHistory'
  | 'clearHistory'
  | 'actOnTask'
  | 'readAttachment'
  | 'discardAttachment'
  | 'copyDraftAttachments'
  | 'discardDraftAttachments'
  | 'attachStoredImage'
  | 'attachFilePath'
  | 'attachments'
  | 'uploads'
> & {
  service: Pick<HostRuntime['service'], 'eventsSince'>;
  eventLog: Pick<HostRuntime['eventLog'], 'cursor'>;
};

export type HostServerLogger = { warn(message: string): void };

/**
 * One client's side of the server: what it is subscribed to, where its notifications go, and
 * its place among the clients this host may send a client request.
 */
type Connection = {
  readonly subscriptions: Set<string>;
  notify(notification: HostNotification): void;
  readonly peer: ClientPeer;
};

/** What the server sends a client: notifications, and since 1.6 the requests of ClientRequestRouter. */
export type HostServerOutgoing = HostNotification | HostRequest;

export type HostServerConnection = {
  /** Never rejects: every failure, a handler's included, comes back as a JSON-RPC error response. */
  handle(request: HostRequest): Promise<HostResponse>;
  /** A client's response to a request the host sent it; false when it answers none. */
  receive(response: HostResponse): boolean;
  /**
   * Drops the connection's subscriptions and fails every client request still waiting on it;
   * nothing more is sent to it.
   */
  close(): void;
};

type Handler<M extends ServedHostMethod> = (
  params: HostParams<M>,
  connection: Connection
) => HostResult<M> | Promise<HostResult<M>>;
type Handlers = { [M in ServedHostMethod]: Handler<M> };

const pendingMethods: ReadonlySet<string> = new Set(pendingHostMethods);

const isServed = (method: HostMethod): method is ServedHostMethod => !pendingMethods.has(method);

/**
 * Session, draft and attachment ids become path components on the host, so each must have the
 * store's id shape (isValidSessionId) before anything reaches the store.
 */
function requireIds(...ids: string[]): void {
  const invalid = ids.find(id => !isValidSessionId(id));
  if (invalid !== undefined) throw new HostMethodError(HOST_ERROR_CODES.invalidParams, `Invalid id: ${invalid}`);
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The fs/createDirectory refusal a person reads in the folder picker. */
function createDirectoryMessage(failure: { reason: CreateDirectoryFailureReason; path: string }, name: string): string {
  switch (failure.reason) {
    case 'invalidName':
      return `"${name}" is not a valid folder name`;
    case 'exists':
      return `${failure.path} already exists`;
    case 'notFound':
      return `Cannot find ${failure.path}`;
    case 'notDirectory':
      return `${failure.path} is not a folder`;
    case 'permissionDenied':
      return `No permission to create ${failure.path}`;
    case 'nameTooLong':
      return `${failure.path} is too long a path`;
    case 'readOnly':
      return `${failure.path} is on a read-only disk`;
    case 'noSpace':
      return `No space left to create ${failure.path}`;
  }
}

function notification<N extends HostNotificationName>(name: N, params: HostNotificationParams<N>): HostNotification {
  return hostNotification(name, params);
}

/**
 * Serves the host protocol for one HostRuntime: validates each request against its method's
 * schema, calls the runtime and maps its answer to the protocol's result shape. Every client
 * gets its own connection; a session's stream events go only to the connections subscribed to
 * it, while list-level changes go to all of them.
 */
export class HostServer {
  /** Where the host's tools send the requests only a client app can serve. */
  readonly clientRequests: ClientRequestRouter;
  private readonly connections = new Set<Connection>();
  private readonly handlers: Handlers;
  private readonly unsubscribe: () => void;
  private readonly unwatchAccount: () => void;

  /** Without `control` the `host/*` methods answer "method not found". */
  constructor(
    private readonly runtime: HostServerRuntime,
    events: HostEventSource,
    private readonly logger: HostServerLogger,
    private readonly control?: HostControl,
    /** Built by the host's composer when its tools need the router before the server exists. */
    clientRequests: ClientRequestRouter = new ClientRequestRouter()
  ) {
    this.clientRequests = clientRequests;
    this.handlers = this.createHandlers();
    this.unsubscribe = events.subscribe(this.eventSink());
    this.unwatchAccount = control
      ? watchHostAccount(control, account => this.broadcast(notification('host/stateChanged', { account })))
      : () => undefined;
  }

  connect(send: (message: HostServerOutgoing) => void): HostServerConnection {
    const connection: Connection = {
      subscriptions: new Set(),
      notify: send,
      peer: this.clientRequests.attach(send),
    };
    this.connections.add(connection);
    return {
      handle: request => this.handle(request, connection),
      receive: response => connection.peer.receive(response),
      close: () => {
        connection.subscriptions.clear();
        this.connections.delete(connection);
        connection.peer.detach();
        void this.runtime.uploads?.abortOwner(connection);
      },
    };
  }

  /** Stops watching the runtime and drops every connection. */
  dispose(): void {
    this.unsubscribe();
    this.unwatchAccount();
    for (const connection of this.connections) connection.peer.detach();
    this.connections.clear();
  }

  private async handle(request: HostRequest, connection: Connection): Promise<HostResponse> {
    const { id, method } = request;
    if (!isHostMethod(method) || !isServed(method)) {
      return hostFailure(id, HOST_ERROR_CODES.methodNotFound, `Method not found: ${method}`);
    }
    try {
      return hostResult(id, await this.invoke(method, request.params, connection));
    } catch (error) {
      if (error instanceof HostMethodError) return hostFailure(id, error.code, error.message, error.data);
      this.logger.warn(`HOST: ${method} failed: ${errorMessage(error)}`);
      return hostFailure(id, HOST_ERROR_CODES.internalError, errorMessage(error));
    }
  }

  private async invoke<M extends ServedHostMethod>(
    method: M,
    rawParams: unknown,
    connection: Connection
  ): Promise<HostResult<M>> {
    const { params: paramsSchema, result: resultSchema } = hostMethods[method];
    const params = paramsSchema.safeParse(rawParams);
    if (!params.success) {
      throw new HostMethodError(HOST_ERROR_CODES.invalidParams, `Invalid params for ${method}`, params.error.issues);
    }
    const handler: Handler<M> = this.handlers[method];
    const result = resultSchema.safeParse(await handler(params.data as HostParams<M>, connection));
    // The runtime answered with something the protocol does not allow: a host bug, not the caller's.
    if (!result.success) throw new Error(`Result of ${method} does not match the protocol`);
    return result.data as HostResult<M>;
  }

  private createHandlers(): Handlers {
    const runtime = this.runtime;
    const control = hostControlHandlers(this.control);
    return {
      ...control,
      // A client below 1.6 lists nothing, and one that agreed to a lower minor gets nothing sent.
      'host/initialize': async (params, connection) => {
        const info = await control['host/initialize'](params);
        const offered = info.protocol.minor >= CLIENT_REQUESTS_SINCE_MINOR ? (params.clientCapabilities ?? []) : [];
        connection.peer.declare(offered);
        return info;
      },
      'client/focus': (_params, connection) => {
        connection.peer.focus();
        return {};
      },
      'session/turnCursor': ({ sessionId }) => ({ turn: runtime.turnCursor(sessionId) }),
      'usage/local': ({ window, force }) => runtime.localUsage.usage(window, force === true),
      'session/list': async () => ({ sessions: await runtime.listSessions() }),
      'session/page': request => runtime.listSessionPage(request),
      'session/get': async ({ sessionId, viewed }) => {
        const session = await runtime.getSession(sessionId, viewed === true);
        const notices = runtime.contextNotices(sessionId);
        return {
          session: sessionForRenderer(session),
          cursor: session?.eventCursor ?? runtime.eventLog.cursor(sessionId),
          ...(notices.length > 0 ? { notices } : {}),
        };
      },
      'session/rename': async ({ sessionId, title }) => ({
        summary: await runtime.renameSession(sessionId, title),
      }),
      'session/create': async request =>
        request ? runtime.createCodeSession(request) : { ok: true, session: await runtime.createSession() },
      'session/setArchived': ({ sessionId, archived, confirmed, archiveChildIds }) =>
        runtime.setSessionArchived(sessionId, archived, { confirmed, archiveChildIds }),
      'session/delete': async ({ sessionId, removeWorktree, allowDiscard }) => {
        await runtime.deleteSession(sessionId, removeWorktree === true, allowDiscard === true);
        return {};
      },
      'session/deleteTree': ({ sessionId, nestedIds, removeWorktree, nestedWorktreeIds, allowDiscard }) =>
        runtime.deleteSessionTree(
          sessionId,
          nestedIds,
          removeWorktree === true,
          nestedWorktreeIds ?? [],
          allowDiscard === true
        ),
      'session/subscribe': ({ sessionId, after }, connection) => this.subscribe(connection, sessionId, after),
      'session/unsubscribe': ({ sessionId }, connection) => {
        connection.subscriptions.delete(sessionId);
        return {};
      },
      'session/statuses': () => ({ statuses: runtime.sessionStatuses() }),
      'turn/send': request => runtime.sendMessage(request),
      'turn/stop': ({ sessionId }) => {
        runtime.stopReply(sessionId);
        return {};
      },
      'request/respond': async request => {
        if (request.kind === 'approval') {
          await runtime.respondToApproval(request.requestId, request.answer);
          return {};
        }
        const reply = taskDecisionReplySchema.safeParse(request);
        if (!reply.success) {
          throw new HostMethodError(HOST_ERROR_CODES.invalidParams, 'Invalid task decision answer', reply.error.issues);
        }
        await runtime.answerTaskDecision(reply.data.sessionId, reply.data.decisionId, reply.data.answer);
        return {};
      },
      'fs/browse': async params => {
        const browsed = await runtime.browseDirectory(params?.path);
        if (!browsed.ok) {
          throw new HostMethodError(HOST_ERROR_CODES.pathUnavailable, `Cannot browse ${browsed.path}`, {
            path: browsed.path,
            reason: browsed.reason,
          } satisfies HostErrorData<'pathUnavailable'>);
        }
        return browsed.listing;
      },
      'fs/createDirectory': async ({ parent, name }) => {
        const created = await runtime.createDirectory(parent, name);
        if (!created.ok) {
          throw new HostMethodError(HOST_ERROR_CODES.pathUnavailable, createDirectoryMessage(created, name.trim()), {
            path: created.path,
            reason: created.reason,
          } satisfies HostErrorData<'pathUnavailable'>);
        }
        return { path: created.path };
      },
      'project/recent': async () => ({ folders: await runtime.listRecentFolders() }),
      'queue/list': async ({ sessionId }) => ({ queued: await runtime.queuedMessages(sessionId) }),
      'queue/cancel': ({ sessionId, queuedId }) => {
        runtime.cancelQueued(sessionId, queuedId);
        return {};
      },
      'queue/sendNow': ({ sessionId, queuedId }) => {
        runtime.sendQueuedNow(sessionId, queuedId);
        return {};
      },
      'project/forgetRecent': async ({ path }) => ({ folders: await runtime.forgetRecentFolder(path) }),
      'project/inspect': async ({ directory }) => ({ inspection: await runtime.inspectProject(directory) }),
      'skills/list': async ({ scope }) => ({ state: await runtime.listSkills(scope) }),
      'skills/setProjectTrusted': async ({ scope, trusted, expectedProjectDirectory }) => ({
        state: await runtime.setProjectSkillsTrusted(scope, trusted, expectedProjectDirectory),
      }),
      'model/list': async ({ force, scope }) => ({
        models:
          scope === 'webChat'
            ? await runtime.listWebChatModels(force === true)
            : await runtime.listModels(force ?? false),
      }),
      'draft/defaults': async () => ({ defaults: await runtime.draftDefaults() }),
      'taskDecision/list': async () => ({ decisions: await runtime.listTaskDecisions() }),
      'session/configure': async ({ sessionId, patch }) => {
        requireIds(sessionId);
        const summary = await runtime.configureSession(sessionId, patch);
        if (!summary) throw new HostMethodError(HOST_ERROR_CODES.sessionNotFound, `No session ${sessionId}`);
        return { summary };
      },
      ...this.sessionActionHandlers(),
      ...this.historyHandlers(),
      ...this.backgroundHandlers(),
      ...this.loopHandlers(),
      'turn/continue': ({ sessionId }) => {
        requireIds(sessionId);
        return runtime.continueReply(sessionId);
      },
      'turn/edit': ({ sessionId, messageId, text }) => {
        requireIds(sessionId);
        return runtime.editMessage(sessionId, messageId, text);
      },
      'turn/regenerate': ({ sessionId, messageId }) => {
        requireIds(sessionId);
        return runtime.regenerateReply(sessionId, messageId);
      },
      ...this.attachmentHandlers(),
    };
  }

  private sessionActionHandlers(): Pick<
    Handlers,
    Extract<ServedHostMethod, 'session/clearContext' | 'session/compact' | 'session/setPinned' | 'task/action'>
  > {
    const runtime = this.runtime;
    const summaryOrNotFound = (sessionId: string, summary: ChatSessionSummary | null) => {
      if (!summary) throw new HostMethodError(HOST_ERROR_CODES.sessionNotFound, `No session ${sessionId}`);
      return { summary };
    };
    return {
      'session/clearContext': ({ sessionId }) => {
        requireIds(sessionId);
        return runtime.clearContext(sessionId);
      },
      'session/compact': ({ sessionId, focus }) => {
        requireIds(sessionId);
        return runtime.compactContext(sessionId, focus);
      },
      'session/setPinned': async ({ sessionId, pinned }) => {
        requireIds(sessionId);
        return summaryOrNotFound(sessionId, await runtime.setSessionPinned(sessionId, pinned));
      },
      'task/action': async ({ sessionId, action }) => {
        requireIds(sessionId);
        return summaryOrNotFound(sessionId, await runtime.actOnTask(sessionId, action));
      },
    };
  }

  private historyHandlers(): Pick<Handlers, Extract<ServedHostMethod, `history/${string}`>> {
    const runtime = this.runtime;
    const requireHistory = () => {
      if (!runtime.hasHistory) {
        throw new HostMethodError(HOST_ERROR_CODES.capabilityUnavailable, 'Local history is unavailable on this host.');
      }
    };
    return {
      'history/state': () => {
        requireHistory();
        return { state: runtime.historyState() };
      },
      'history/setForSession': async ({ sessionId, enabled }) => {
        requireIds(sessionId);
        if (enabled) requireHistory();
        return { summary: await runtime.setSessionHistory(sessionId, enabled) };
      },
      'history/search': ({ query, limit }) => {
        requireHistory();
        return { results: runtime.searchHistory(query, limit) };
      },
      'history/clear': () => {
        requireHistory();
        return { state: runtime.clearHistory() };
      },
      'history/searchMessages': ({ query, mode, limit }) => {
        requireHistory();
        return runtime.searchMessages(query, mode, limit);
      },
      'history/messageSearch': () => {
        requireHistory();
        return { state: runtime.messageSearchState() };
      },
      'history/setMessageSearch': async ({ enabled, nudgeDismissed }) => {
        requireHistory();
        return {
          state: await runtime.setMessageSearch({
            ...(enabled !== undefined ? { enabled } : {}),
            ...(nudgeDismissed ? { nudgeDismissed } : {}),
          }),
        };
      },
    };
  }

  private backgroundHandlers(): Pick<Handlers, Extract<ServedHostMethod, `background/${string}`>> {
    const runtime = this.runtime;
    return {
      'background/stop': async ({ sessionId, processId }) => {
        const stopped = await runtime.stopBackgroundProcess(sessionId, processId);
        if (!stopped.ok) {
          throw new HostMethodError(HOST_ERROR_CODES.processNotFound, `No background process ${processId}`, {
            sessionId,
            processId,
          } satisfies HostErrorData<'processNotFound'>);
        }
        return { process: stopped.process };
      },
      'background/list': ({ sessionId }) => ({ processes: runtime.listBackgroundProcesses(sessionId) }),
      'background/read': ({ sessionId, processId, cursor }) => {
        const read = runtime.readBackgroundOutput(sessionId, processId, cursor);
        if (!read) {
          throw new HostMethodError(HOST_ERROR_CODES.processNotFound, `No background process ${processId}`, {
            sessionId,
            processId,
          } satisfies HostErrorData<'processNotFound'>);
        }
        return { process: read.info, text: read.text, cursor: read.cursor, missed: read.missed };
      },
      'background/moveToBackground': ({ sessionId, callId }) => runtime.moveToBackground(sessionId, callId),
    };
  }

  private loopHandlers(): Pick<Handlers, Extract<ServedHostMethod, `loop/${string}`>> {
    const runtime = this.runtime;
    return {
      'loop/command': ({ sessionId, command }) => runtime.loopCommand(sessionId, command),
      'loop/get': ({ sessionId }) => ({ state: runtime.getLoop(sessionId) }),
    };
  }

  private attachmentHandlers(): Pick<Handlers, Extract<ServedHostMethod, `attachment/${string}`>> {
    const runtime = this.runtime;
    const uploads = () => {
      if (!runtime.uploads) {
        throw new HostMethodError(HOST_ERROR_CODES.capabilityUnavailable, 'This host keeps no attachments');
      }
      return runtime.uploads;
    };
    const withStore = <T>(run: () => Promise<T>): Promise<T> => {
      uploads();
      return run();
    };
    return {
      'attachment/uploadBegin': (request, connection) => uploads().begin(connection, request),
      'attachment/uploadBeginTruncated': (request, connection) => uploads().begin(connection, request),
      'attachment/uploadChunk': ({ uploadId, index, data }, connection) =>
        uploads().chunk(connection, uploadId, index, data),
      'attachment/uploadCommit': ({ uploadId, sha256 }, connection) => uploads().commit(connection, uploadId, sha256),
      'attachment/uploadAbort': async ({ uploadId }, connection) => {
        await uploads().abort(connection, uploadId);
        return {};
      },
      'attachment/read': ({ sessionId, attachmentId }) =>
        withStore(async () => {
          requireIds(sessionId, attachmentId);
          const read = await runtime.readAttachment(sessionId, attachmentId);
          if (!read.ok) {
            throw new HostMethodError(
              HOST_ERROR_CODES.attachmentRefused,
              'That attachment cannot be read as text or an image',
              {
                reason: read.reason,
              } satisfies HostErrorData<'attachmentRefused'>
            );
          }
          return { content: read.content };
        }),
      'attachment/discard': ({ sessionId, attachmentId }) =>
        withStore(async () => {
          requireIds(sessionId, attachmentId);
          await runtime.discardAttachment(sessionId, attachmentId);
          return {};
        }),
      'attachment/copyDraft': ({ draftId, sessionId, attachmentIds }) =>
        withStore(async () => {
          requireIds(draftId, sessionId, ...attachmentIds);
          await runtime.copyDraftAttachments(draftId, sessionId, attachmentIds);
          return {};
        }),
      'attachment/discardDraft': ({ draftId }) =>
        withStore(async () => {
          requireIds(draftId);
          await runtime.discardDraftAttachments(draftId);
          return {};
        }),
      'attachment/fromMedia': ({ sessionId, ref }) => withStore(() => runtime.attachStoredImage(sessionId, ref)),
      'attachment/fromPath': ({ sessionId, path }) => withStore(() => runtime.attachFilePath(sessionId, path)),
    };
  }

  // Synchronous from the replay read to the subscription being recorded, so no live event can
  // land between them and be either lost or sent twice.
  private subscribe(
    connection: Connection,
    sessionId: string,
    after: HostParams<'session/subscribe'>['after']
  ): HostResult<'session/subscribe'> {
    const replay = after ? this.runtime.service.eventsSince(sessionId, after) : { ok: true as const, events: [] };
    if (!replay.ok) {
      throw new HostMethodError(
        HOST_ERROR_CODES.snapshotRequired,
        'The events after this cursor are no longer held; read the session again',
        { sessionId }
      );
    }
    connection.subscriptions.add(sessionId);
    for (const event of replay.events) this.sendEvent(connection, event);
    return { cursor: this.runtime.eventLog.cursor(sessionId) };
  }

  private sendEvent(connection: Connection, event: ChatStreamEvent): void {
    if (event.seq === undefined) {
      this.logger.warn(`HOST: dropped an unsequenced ${event.type} event for ${event.sessionId}`);
      return;
    }
    connection.notify(
      notification('session/event', {
        sessionId: event.sessionId,
        seq: event.seq,
        epoch: this.runtime.eventLog.cursor(event.sessionId).epoch,
        event,
      })
    );
  }

  private broadcast(message: HostNotification): void {
    for (const connection of this.connections) connection.notify(message);
  }

  private eventSink(): HostEventSink {
    return {
      streamEvent: event => {
        for (const connection of this.connections) {
          if (connection.subscriptions.has(event.sessionId)) this.sendEvent(connection, event);
        }
        if (event.type === 'spawn-failed') {
          const { sessionId, title, message } = event;
          this.broadcast(notification('session/spawnFailed', { sessionId, title, message }));
        }
        if (event.type === 'context-notice') {
          const { type, sessionId, message, kind } = event;
          this.broadcast(
            notification('session/contextNotice', { event: { type, sessionId, message, ...(kind ? { kind } : {}) } })
          );
        }
        if (event.type === 'context-notice-cleared') {
          const { type, sessionId, kind } = event;
          this.broadcast(notification('session/contextNotice', { event: { type, sessionId, kind } }));
        }
      },
      sessionSummary: summary => this.broadcast(notification('session/summaryChanged', { summary })),
      // Sent whether or not the status itself moved, as the renderer IPC push is: a background
      // job starting or ending changes only the event's detail, and the sidebar draws that too.
      sessionStatus: event => this.broadcast(notification('session/statusChanged', { event })),
      queueChanged: event => this.broadcast(notification('session/queueChanged', { event })),
      taskDecisions: decisions => this.broadcast(notification('session/taskDecisionsChanged', { decisions })),
      backgroundChanged: sessionId =>
        this.broadcast(
          notification('background/changed', { sessionId, processes: this.runtime.listBackgroundProcesses(sessionId) })
        ),
      historyChanged: () => {
        try {
          this.broadcast(notification('history/changed', { state: this.runtime.historyState() }));
        } catch (error) {
          this.logger.warn(`HOST: could not report a history change: ${errorMessage(error)}`);
        }
      },
      historyIndexing: progress => this.broadcast(notification('history/indexing', progress)),
      messageSearchChanged: state => this.broadcast(notification('history/messageSearchChanged', { state })),
      loopChanged: (sessionId, state) => this.broadcast(notification('session/loopChanged', { sessionId, state })),
    };
  }
}
