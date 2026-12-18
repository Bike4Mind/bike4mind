import type {
  ChatQueueEvent,
  ChatSessionStatusEvent,
  ChatSessionSummary,
  ChatStreamEvent,
  ContextNoticeKind,
} from '@shared/chat';
import { HELD_CONTEXT_NOTICE_KINDS } from '@shared/chat';
import type { LoopState } from '@shared/loop';
import type { PendingTaskDecision } from '@shared/orchestration';
import {
  LOCAL_HOST_ID,
  type HostBridgeApi,
  type HostBridgeResponse,
  type HostNotificationDelivery,
} from '@shared/hostBridge';
import type {
  HostConnectionsApi,
  HostConnectionState,
  HostEntry,
  HostInfo,
  HostInstallApi,
  HostInstallProgressEvent,
  HostInstallResult,
  HostUninstallResult,
  HostKeyOffer,
  ManualHostAddState,
  SshAliasDescription,
  SshAliasEntry,
  SshHostRouteEntry,
} from '@shared/hostConnection';
import { parseSshTargetInput } from '@shared/sshTarget';
import { HOST_ERROR_CODES, HOST_PROTOCOL_VERSION, hostNotification } from '@shared/hostProtocol';
import { pageSessions, sessionPageRequestSchema } from '@shared/sessionPage';

type ChatStubs = Partial<{
  listSessions(): Promise<ChatSessionSummary[]>;
  getSessionStatuses(): Promise<ChatSessionStatusEvent[]>;
  onSessionSummary(listener: (summary: ChatSessionSummary) => void): unknown;
  onSessionStatus(listener: (event: ChatSessionStatusEvent) => void): unknown;
  // The names below are the test-side stubs a test emits through; the bridge turns each into the
  // host notification the renderer now listens to.
  onStreamEvent(listener: (event: ChatStreamEvent) => void): unknown;
  onQueueChanged(listener: (event: ChatQueueEvent) => void): unknown;
  onTaskDecisions(listener: (decisions: PendingTaskDecision[]) => void): unknown;
  onHistoryChanged(listener: () => void): unknown;
  onLocalNotification(listener: (method: string, params: unknown) => void): unknown;
  onLoopChanged(listener: (event: { sessionId: string; state: LoopState | null }) => void): unknown;
  listTaskDecisions(): Promise<PendingTaskDecision[]>;
}>;

type ChatStub = (...args: never[]) => unknown;
type ChatMethodStubs = Partial<Record<string, ChatStub>>;

/** The `window.b4m.chat` stubs the bridge answers from, for a test that swaps one after mounting. */
export const chatStubs = (): ChatStubs & ChatMethodStubs =>
  (window as unknown as { b4m: { chat?: ChatStubs & ChatMethodStubs } }).b4m.chat ?? {};

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? Object.fromEntries(Object.entries(value)) : {};

/** Stub sessions are often partial fixtures; the host protocol needs an id, which a real host always sets. */
const withId = (session: unknown, id: unknown): unknown => {
  if (session === null || session === undefined) return null;
  const fields = asRecord(session);
  return 'id' in fields ? session : { id, ...fields };
};

const TEST_EPOCH = 'test';

/** How one host method is answered from a same-named chat stub: which stub, with which old-shape arguments, and how its result is wrapped. */
type Route = {
  stub: string;
  args(params: Record<string, unknown>): unknown[];
  result(stubResult: unknown, params: Record<string, unknown>): unknown;
};

const route = (stub: string, args: Route['args'], result: Route['result'] = () => ({})): Route => ({
  stub,
  args,
  result,
});

const routeFor = (
  method: string,
  params: Record<string, unknown>,
  cursorOf: (sessionId: unknown) => { epoch: string; seq: number },
  noticesOf: (sessionId: unknown) => { kind: ContextNoticeKind; message: string }[]
): Route | undefined => {
  switch (method) {
    case 'session/get':
      return route(
        'getSession',
        p => (p.viewed === undefined ? [p.sessionId] : [p.sessionId, p.viewed]),
        (r, p) => {
          const notices = noticesOf(p.sessionId);
          return {
            session: withId(r, p.sessionId),
            cursor: cursorOf(p.sessionId),
            ...(notices.length > 0 ? { notices } : {}),
          };
        }
      );
    case 'session/create':
      return route(
        'createCodeSession',
        p => [p],
        r => r
      );
    case 'session/rename':
      return route(
        'renameSession',
        p => [p.sessionId, p.title],
        r => ({ summary: r ?? null })
      );
    case 'session/setArchived':
      return route(
        'setSessionArchived',
        p => [p.sessionId, p.archived],
        r => ({ summary: r ?? null })
      );
    case 'session/delete':
      return route('deleteSession', p => [p.sessionId, p.removeWorktree]);
    case 'session/deleteTree':
      return route(
        'deleteSessionTree',
        p => [p.sessionId, p.nestedIds, p.removeWorktree, p.nestedWorktreeIds, { allowDiscard: p.allowDiscard }],
        r => r
      );
    case 'turn/send':
      return route(
        'sendMessage',
        p => [p],
        r => r
      );
    case 'turn/stop':
      return route('stopReply', p => [p.sessionId]);
    case 'request/respond':
      return params.kind === 'taskDecision'
        ? route('answerTaskDecision', p => [p.sessionId, p.decisionId, p.answer])
        : route('respondToApproval', p => [p.requestId, p.answer]);
    case 'queue/list':
      return route(
        'getQueuedMessages',
        p => [p.sessionId],
        r => ({ queued: r })
      );
    case 'queue/cancel':
      return route('cancelQueuedMessage', p => [p.sessionId, p.queuedId]);
    case 'queue/sendNow':
      return route('sendQueuedMessageNow', p => [p.sessionId, p.queuedId]);
    case 'model/list':
      if (params.scope === 'webChat') {
        return route(
          'listWebChatModels',
          p => [p.force === true],
          r => ({ models: r })
        );
      }
      return route(
        'listModels',
        p => (p.force === undefined ? [] : [p.force]),
        r => ({ models: r })
      );
    case 'draft/defaults':
      return route(
        'defaultsForNewSession',
        () => [],
        r => ({ defaults: r })
      );
    case 'project/recent':
      return route(
        'listRecentFolders',
        () => [],
        r => ({ folders: r })
      );
    case 'project/forgetRecent':
      return route(
        'removeRecentFolder',
        p => [p.path],
        r => ({ folders: r })
      );
    case 'project/inspect':
      return route(
        'inspectProject',
        p => [p.directory],
        r => ({ inspection: r })
      );
    case 'turn/continue':
      return route(
        'continueReply',
        p => [p.sessionId],
        r => r
      );
    case 'turn/edit':
      return route(
        'editMessage',
        p => [{ sessionId: p.sessionId, messageId: p.messageId, text: p.text }],
        r => r
      );
    case 'session/clearContext':
      return route(
        'clearContext',
        p => [p.sessionId],
        r => r
      );
    case 'session/compact':
      return route(
        'compactContext',
        p => [p.sessionId, p.focus ?? ''],
        r => r
      );
    case 'session/setPinned':
      return route(
        'setSessionPinned',
        p => [p.sessionId, p.pinned],
        r => ({ summary: r ?? null })
      );
    case 'task/action':
      return route(
        'taskAction',
        p => [p.sessionId, p.action],
        r => ({ summary: r })
      );
    case 'history/setForSession':
      return route(
        'setSessionHistory',
        p => [p.sessionId, p.enabled],
        r => ({ summary: r ?? null })
      );
    case 'history/search':
      return route(
        'searchHistory',
        p => [p.query],
        r => ({ results: r })
      );
    case 'history/searchMessages':
      return route(
        'searchMessages',
        p => [p.query, p.mode],
        r => r ?? { messages: [], pages: [] }
      );
    case 'history/messageSearch':
      return route(
        'messageSearchState',
        () => [],
        r => ({ state: r ?? { enabled: false, explicit: false, nudgeDismissed: false } })
      );
    case 'history/setMessageSearch':
      return route(
        'setMessageSearch',
        p => [p],
        r => ({ state: r })
      );
    case 'history/clear':
      return route(
        'clearHistory',
        () => [],
        r => ({ state: r })
      );
    case 'history/state':
      return route(
        'historyState',
        () => [],
        r => ({ state: r })
      );
    case 'turn/regenerate':
      return route(
        'regenerateReply',
        p => [p.sessionId],
        r => r
      );
    case 'attachment/read':
      return route(
        'readAttachment',
        p => [p.sessionId, p.attachmentId],
        r => ({ content: r ?? null })
      );
    case 'attachment/discard':
      return route('discardAttachment', p => [p.sessionId, p.attachmentId]);
    case 'attachment/copyDraft':
      return route('copyDraftAttachments', p => [p.draftId, p.sessionId, p.attachmentIds]);
    case 'attachment/discardDraft':
      return route('discardDraftAttachments', p => [p.draftId]);
    case 'attachment/fromMedia':
      return route(
        'attachImage',
        p => [p.sessionId, p.ref],
        r => r
      );
    case 'attachment/fromPath':
      return route(
        'attachFilePath',
        p => [p.sessionId, p.path],
        r => r
      );
    case 'background/list':
      return route(
        'listBackgroundProcesses',
        p => [p.sessionId],
        r => ({ processes: Array.isArray(r) ? r : [] })
      );
    case 'background/read':
      return route(
        'readBackgroundOutput',
        p => [p.sessionId, p.processId],
        (r, p) => ({
          process: { id: p.processId, sessionId: p.sessionId, status: 'running' },
          text: typeof r === 'string' ? r : '',
          cursor: 0,
          missed: 0,
        })
      );
    case 'background/moveToBackground':
      return route(
        'moveCommandToBackground',
        p => [p.sessionId, p.callId],
        r => r
      );
    case 'loop/command':
      return route(
        'loopCommand',
        p => [p.sessionId, p.command],
        r => r
      );
    case 'loop/get':
      return route(
        'getLoop',
        p => [p.sessionId],
        r => ({ state: r ?? null })
      );
    case 'background/stop':
      return route(
        'stopBackgroundProcess',
        p => [p.sessionId, p.processId],
        r => (r && typeof r === 'object' ? { process: r } : {})
      );
    default:
      return undefined;
  }
};

/** The per-setting stub each `session/configure` patch key used to be sent through, in the order main applied them. */
const CONFIGURE_STUBS = [
  ['model', 'setSessionModel'],
  ['approvalMode', 'setApprovalMode'],
  ['reasoningEffort', 'setSessionReasoningEffort'],
  ['promptCacheTtl', 'setSessionPromptCacheTtl'],
  ['generation', 'setSessionGeneration'],
] as const;

async function configure(chat: ChatMethodStubs, params: Record<string, unknown>): Promise<HostBridgeResponse> {
  const patch = asRecord(params.patch);
  let summary: unknown = null;
  try {
    for (const [key, stubName] of CONFIGURE_STUBS) {
      if (!(key in patch)) continue;
      const stub = chat[stubName];
      if (!stub) return notServed(`session/configure (${key})`);
      summary = await Reflect.apply(stub, undefined, [params.sessionId, patch[key]]);
      // A stub's null is the old "no such session"; the host answers that as sessionNotFound.
      if (!summary) {
        return {
          ok: false,
          error: { code: HOST_ERROR_CODES.sessionNotFound, message: `No session ${params.sessionId}` },
        };
      }
    }
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    return { ok: false, error: { code: HOST_ERROR_CODES.internalError, message } };
  }
  return { ok: true, result: { summary } };
}

const asUnsubscribe = (value: unknown): (() => void) =>
  typeof value === 'function' ? () => void value() : () => undefined;

/** A connected host's `host/info`, advertising `capabilities`. */
export const fakeHostInfo = (hostId: string, capabilities: readonly string[] = []): HostInfo => ({
  hostId,
  hostName: hostId,
  hostVersion: 'test',
  protocol: HOST_PROTOCOL_VERSION,
  capabilities: [...capabilities],
  platform: 'linux',
  homeDirectory: '/home/test',
  account: null,
});

const LOCAL_ENTRY: HostEntry = {
  hostId: LOCAL_HOST_ID,
  label: 'This Mac',
  kind: 'local',
  state: { status: 'connected', info: fakeHostInfo(LOCAL_HOST_ID), latencyMs: 0 },
};

/** Host management for a test whose bridge serves the local host only: it is listed, connected, and never changes. */
export const localHostConnections = (): HostConnectionsApi => ({
  list: async () => [LOCAL_ENTRY],
  onStateChanged: () => () => undefined,
  connect: async () => undefined,
  disconnect: async () => undefined,
  remove: async () => undefined,
  sshAliases: async () => [],
  describeSshAliases: async () => [],
  addSshHost: async alias => {
    throw new Error(`No SSH alias ${alias} in this test`);
  },
  sshHostRoutes: async () => [],
  addManualSshHost: async input => {
    throw new Error(`No machine ${input} can be added in this test`);
  },
  cancelManualSshHost: async () => undefined,
  onManualSshHostAdd: listener => {
    listener({ revision: 0, status: 'idle' });
    return () => undefined;
  },
  confirmManualSshHostKey: async () => {
    throw new Error('No host key is waiting in this test');
  },
  reviewSshHostKey: async hostId => {
    throw new Error(`No host key to review for ${hostId} in this test`);
  },
  trustSshHostKey: async hostId => {
    throw new Error(`No host key to trust for ${hostId} in this test`);
  },
});

/** A second host served by the bridge from plain data, for tests of sessions on another machine. */
export type FakeRemoteHostOptions = {
  hostId: string;
  label?: string;
  capabilities?: readonly string[];
  /** What its `session/page` lists. */
  sessions?: readonly ChatSessionSummary[];
  statuses?: readonly ChatSessionStatusEvent[];
  /** Starts connected unless false; 'connecting' is a host main is still reaching. */
  connected?: boolean | 'connecting';
  /** The exact connection state to start in (needs sign-in, failed, ...); wins over `connected`. */
  state?: HostConnectionState;
  /** Whether the user already agreed to installs on it, as main records. */
  installConsent?: boolean;
  /** Methods it fails with an internal error while connected. */
  failing?: readonly string[];
  /** Answers any other method; undefined fails it as one the host does not serve. */
  answer?: (method: string, params: Record<string, unknown>) => unknown;
};

/** Drives the faked remote host from a test. */
export type FakeRemoteHost = {
  readonly hostId: string;
  /** Every request sent to it, in order. */
  readonly requests: { method: string; params: Record<string, unknown> }[];
  sessions: ChatSessionSummary[];
  setConnected(connected: boolean | 'connecting'): void;
  /** Moves the host to any connection state, as main would push it. */
  setState(state: HostConnectionState): void;
  /** Main's record of the user's consent to installs, pushed with the host list. */
  setInstallConsent(consent: boolean): void;
  /** Holds every `method` request until the returned release is called. */
  hold(method: string): () => void;
  /** A notification from this host, delivered as its bridge would. */
  notify(method: string, params: unknown): void;
  /** A live event on one of its sessions, numbered per session and sent only while subscribed. */
  emitStreamEvent(event: ChatStreamEvent): void;
};

/** What the faked host management was asked to do, and what its installer answers. */
export type FakeHostManagement = {
  connects: string[];
  disconnects: string[];
  removes: string[];
  added: string[];
  installs: string[];
  updates: { hostId: string; force: boolean }[];
  /** What install resolves with. */
  installResult: HostInstallResult;
  /** What each update resolves with, in order; the last one repeats. */
  updateResults: HostInstallResult[];
  uninstalls: { hostId: string; force: boolean }[];
  /** What each uninstall resolves with, in order; the last one repeats. */
  uninstallResults: HostUninstallResult[];
  emitProgress(event: HostInstallProgressEvent): void;
  /** Every text handed to addManualSshHost, and how many times the add was cancelled. */
  manualAdds: string[];
  manualCancels: number;
  /** Main's typed-host add; addManualSshHost moves it to testing, a test moves it on from there. */
  manualAdd(): ManualHostAddState;
  setManualAdd(next: DistributiveOmit<ManualHostAddState, 'revision'>): void;
  /** Fingerprints the add's host key question was answered with. */
  hostKeyConfirms: string[];
  /** What reviewSshHostKey resolves with for a saved host; null rejects as main does when it cannot read one. */
  hostKeyOffer: HostKeyOffer | null;
  hostKeyReviews: string[];
  hostKeyTrusts: { hostId: string; fingerprint: string }[];
  /** What trustSshHostKey rejects with, as main does when the machine then presents another key. */
  hostKeyTrustError: string | null;
};

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type BridgeHostOptions = {
  remote?: FakeRemoteHostOptions;
  /** The local host's state, for a test of its daemon; connected and never changing by default. */
  local?: HostConnectionState;
  /** The Host aliases `~/.ssh/config` lists. */
  aliases?: readonly SshAliasEntry[];
  descriptions?: Readonly<Record<string, SshAliasDescription>>;
};

export type ChatBackedHostBridge = HostBridgeApi &
  HostConnectionsApi &
  HostInstallApi & {
    management: FakeHostManagement;
    /** The faked second host, when the bridge was made with one. */
    remote: FakeRemoteHost | null;
  };

/**
 * A local host bridge for renderer tests written against `window.b4m.chat` stubs: it answers the
 * host methods the renderer uses from the same-named stubs, read at call time so a test may replace
 * one after stubbing the bridge, with the stubs' old argument shapes. A method whose stub is
 * missing fails as one the host does not serve; a stub that throws fails with its message.
 * Stream events are numbered per session and reach only subscribed sessions, as a host sends them.
 */
export function chatBackedHostBridge(options: BridgeHostOptions = {}): ChatBackedHostBridge {
  // One upstream subscription shared by every listener, as the real bridge's single IPC channel is.
  const listeners = new Set<(delivery: HostNotificationDelivery) => void>();
  const deliver = (delivery: HostNotificationDelivery) => listeners.forEach(listener => listener(delivery));
  let unsubscribeUpstream: () => void = () => undefined;
  const seqs = new Map<string, number>();
  const subscribed = new Set<string>();
  const cursorOf = (sessionId: unknown) => ({
    epoch: TEST_EPOCH,
    seq: typeof sessionId === 'string' ? (seqs.get(sessionId) ?? 0) : 0,
  });
  const notifyLocal = (notification: HostNotificationDelivery['notification']) =>
    deliver({ hostId: LOCAL_HOST_ID, notification });
  // The held notices in force, kept the way the host's ContextNotices keeps them.
  const heldNotices = new Map<string, Map<ContextNoticeKind, string>>();
  const holdNotice = (event: ChatStreamEvent) => {
    if (event.type === 'context-notice' && event.kind && HELD_CONTEXT_NOTICE_KINDS.includes(event.kind)) {
      const held = heldNotices.get(event.sessionId) ?? new Map<ContextNoticeKind, string>();
      heldNotices.set(event.sessionId, held.set(event.kind, event.message));
    }
    if (event.type === 'context-notice-cleared') heldNotices.get(event.sessionId)?.delete(event.kind);
  };
  const noticesOf = (sessionId: unknown) =>
    typeof sessionId === 'string'
      ? [...(heldNotices.get(sessionId) ?? [])].map(([kind, message]) => ({ kind, message }))
      : [];
  const emitStreamEvent = (event: ChatStreamEvent) => {
    holdNotice(event);
    const seq = (seqs.get(event.sessionId) ?? 0) + 1;
    seqs.set(event.sessionId, seq);
    if (subscribed.has(event.sessionId)) {
      notifyLocal(hostNotification('session/event', { sessionId: event.sessionId, seq, epoch: TEST_EPOCH, event }));
    }
    if (event.type === 'context-notice' || event.type === 'context-notice-cleared') {
      notifyLocal(hostNotification('session/contextNotice', { event }));
    }
    if (event.type === 'spawn-failed') {
      notifyLocal(
        hostNotification('session/spawnFailed', {
          sessionId: event.sessionId,
          title: event.title,
          message: event.message,
        })
      );
    }
  };
  const subscribeUpstream = () => {
    const chat = chatStubs();
    const offStream = asUnsubscribe(chat.onStreamEvent?.(emitStreamEvent));
    const offQueue = asUnsubscribe(
      chat.onQueueChanged?.(event => notifyLocal(hostNotification('session/queueChanged', { event })))
    );
    const offDecisions = asUnsubscribe(
      chat.onTaskDecisions?.(decisions => notifyLocal(hostNotification('session/taskDecisionsChanged', { decisions })))
    );
    const offHistory = asUnsubscribe(
      chat.onHistoryChanged?.(() => notifyLocal(hostNotification('history/changed', { state: { entries: 0 } })))
    );
    // Any other local notification, by method, for hooks with no older chat-bridge event.
    const offLocal = asUnsubscribe(
      chat.onLocalNotification?.((method, params) => notifyLocal(hostNotification(method, params)))
    );
    const offLoop = asUnsubscribe(
      chat.onLoopChanged?.(event => notifyLocal(hostNotification('session/loopChanged', event)))
    );
    const offSummary = asUnsubscribe(
      chat.onSessionSummary?.(summary =>
        deliver({ hostId: LOCAL_HOST_ID, notification: hostNotification('session/summaryChanged', { summary }) })
      )
    );
    const offStatus = asUnsubscribe(
      chat.onSessionStatus?.(event =>
        deliver({ hostId: LOCAL_HOST_ID, notification: hostNotification('session/statusChanged', { event }) })
      )
    );
    return () => {
      offStream();
      offQueue();
      offDecisions();
      offHistory();
      offLocal();
      offLoop();
      offSummary();
      offStatus();
    };
  };
  const hostListeners = new Set<(hosts: HostEntry[]) => void>();
  const announce = () => hostListeners.forEach(listener => listener(entries()));
  const remote = options.remote ? createFakeRemote(options.remote, deliver, announce) : null;
  const local: HostEntry = options.local ? { ...LOCAL_ENTRY, state: options.local } : LOCAL_ENTRY;
  const entries = (): HostEntry[] => (remote ? [local, remote.entry()] : [local]);
  const progressListeners = new Set<(event: HostInstallProgressEvent) => void>();
  const unfinished = new Map<string, HostInstallProgressEvent>();
  const manualListeners = new Set<(state: ManualHostAddState) => void>();
  let manualAdd: ManualHostAddState = { revision: 0, status: 'idle' };
  const routes: SshHostRouteEntry[] = (options.aliases ?? []).flatMap(entry =>
    entry.hostId === null ? [] : [{ hostId: entry.hostId, route: { source: 'sshConfigAlias', alias: entry.alias } }]
  );
  const management: FakeHostManagement = {
    connects: [],
    disconnects: [],
    removes: [],
    added: [],
    installs: [],
    updates: [],
    installResult: { status: 'installed', version: 'test', restarted: false },
    updateResults: [{ status: 'installed', version: 'test', restarted: true }],
    uninstalls: [],
    uninstallResults: [{ status: 'uninstalled' }],
    emitProgress: event => {
      // Kept as main keeps it (registerSshHosts broadcastInstallProgress), for the snapshot.
      const { phase } = event.progress;
      if (phase === 'done' || phase === 'confirmationRequired' || phase === 'removed') unfinished.delete(event.hostId);
      else unfinished.set(event.hostId, event);
      progressListeners.forEach(listener => listener(event));
    },
    manualAdds: [],
    manualCancels: 0,
    hostKeyConfirms: [],
    hostKeyOffer: null,
    hostKeyReviews: [],
    hostKeyTrusts: [],
    hostKeyTrustError: null,
    manualAdd: () => manualAdd,
    setManualAdd: next => {
      manualAdd = { ...next, revision: manualAdd.revision + 1 };
      manualListeners.forEach(listener => listener(manualAdd));
    },
  };
  return {
    remote: remote?.controls ?? null,
    management,
    list: async () => entries(),
    onStateChanged(listener) {
      hostListeners.add(listener);
      return () => hostListeners.delete(listener);
    },
    async connect(hostId) {
      management.connects.push(hostId);
      if (remote?.controls.hostId === hostId) remote.controls.setConnected(true);
    },
    async disconnect(hostId) {
      management.disconnects.push(hostId);
      if (remote?.controls.hostId === hostId) remote.controls.setConnected(false);
    },
    async remove(hostId) {
      management.removes.push(hostId);
    },
    sshAliases: async () => [...(options.aliases ?? [])],
    describeSshAliases: async () => Object.values(options.descriptions ?? {}),
    addSshHost: async alias => {
      management.added.push(alias);
      return `host-${alias}`;
    },
    sshHostRoutes: async () => [...routes],
    // As main's ManualHostAdder: refuses bad text and a second add, else starts testing.
    async addManualSshHost(input) {
      management.manualAdds.push(input);
      if (manualAdd.status === 'testing') throw new Error('Another machine is being added. Wait for it or cancel it.');
      const parsed = parseSshTargetInput(input);
      if (!parsed.ok) throw new Error(`Not a machine Desktop can add: ${parsed.error}`);
      management.setManualAdd({ status: 'testing', input, route: { source: 'manual', target: parsed.target } });
    },
    async cancelManualSshHost() {
      management.manualCancels += 1;
      if (manualAdd.status === 'testing' || manualAdd.status === 'hostKeyConfirmation') {
        management.setManualAdd({ status: 'idle' });
      }
    },
    // As main's ManualHostAdder.confirmHostKey: only the key on show, then the add tests on.
    async confirmManualSshHostKey(fingerprint) {
      management.hostKeyConfirms.push(fingerprint);
      if (manualAdd.status !== 'hostKeyConfirmation' || manualAdd.hostKey.fingerprint !== fingerprint) {
        throw new Error('That host key is no longer the one waiting to be trusted.');
      }
      management.setManualAdd({ status: 'testing', input: manualAdd.input, route: manualAdd.route });
    },
    async reviewSshHostKey(hostId) {
      management.hostKeyReviews.push(hostId);
      if (!management.hostKeyOffer) throw new Error('Desktop could not read the host key to show it.');
      return management.hostKeyOffer;
    },
    async trustSshHostKey(hostId, fingerprint) {
      management.hostKeyTrusts.push({ hostId, fingerprint });
      if (management.hostKeyTrustError) throw new Error(management.hostKeyTrustError);
    },
    onManualSshHostAdd(listener) {
      manualListeners.add(listener);
      listener(manualAdd);
      return () => manualListeners.delete(listener);
    },
    async install(hostId) {
      management.installs.push(hostId);
      // Installing records the consent in main, which shows on the host's entry.
      if (remote?.controls.hostId === hostId) remote.controls.setInstallConsent(true);
      return management.installResult;
    },
    async update(hostId, { force }) {
      management.updates.push({ hostId, force });
      const index = Math.min(management.updates.length - 1, management.updateResults.length - 1);
      return management.updateResults[index] ?? management.installResult;
    },
    async uninstall(hostId, { force }) {
      management.uninstalls.push({ hostId, force });
      const index = Math.min(management.uninstalls.length - 1, management.uninstallResults.length - 1);
      return management.uninstallResults[index] ?? { status: 'uninstalled' };
    },
    onInstallProgress(listener, onSnapshot) {
      progressListeners.add(listener);
      onSnapshot([...unfinished.values()]);
      return () => progressListeners.delete(listener);
    },
    async request(hostId, method, params): Promise<HostBridgeResponse> {
      if (remote && hostId === remote.controls.hostId) return remote.request(method, asRecord(params));
      const chat = chatStubs();
      if (hostId === LOCAL_HOST_ID && method === 'session/list') {
        return { ok: true, result: { sessions: (await chat.listSessions?.()) ?? [] } };
      }
      // Paged the way the host pages it, over whatever the test's listSessions stub returns. Ties
      // keep the stub's order, as SessionStore.list's stable sort does.
      if (hostId === LOCAL_HOST_ID && method === 'session/page') {
        const all = [...((await chat.listSessions?.()) ?? [])].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        return { ok: true, result: pageSessions(all, sessionPageRequestSchema.parse(params)) };
      }
      if (hostId === LOCAL_HOST_ID && method === 'session/statuses') {
        return { ok: true, result: { statuses: (await chat.getSessionStatuses?.()) ?? [] } };
      }
      if (hostId === LOCAL_HOST_ID && method === 'taskDecision/list') {
        return { ok: true, result: { decisions: (await chat.listTaskDecisions?.()) ?? [] } };
      }
      const sessionId = asRecord(params).sessionId;
      if (hostId === LOCAL_HOST_ID && method === 'session/subscribe' && typeof sessionId === 'string') {
        subscribed.add(sessionId);
        return { ok: true, result: { cursor: cursorOf(sessionId) } };
      }
      if (hostId === LOCAL_HOST_ID && method === 'session/unsubscribe' && typeof sessionId === 'string') {
        subscribed.delete(sessionId);
        return { ok: true, result: {} };
      }
      if (hostId === LOCAL_HOST_ID && method === 'session/configure') return configure(chat, asRecord(params));
      const matched = hostId === LOCAL_HOST_ID ? routeFor(method, asRecord(params), cursorOf, noticesOf) : undefined;
      const stub = matched && chat[matched.stub];
      if (!matched || !stub) {
        return { ok: false, error: { code: HOST_ERROR_CODES.methodNotFound, message: `Not faked: ${method}` } };
      }
      try {
        return {
          ok: true,
          result: matched.result(
            await Reflect.apply(stub, undefined, matched.args(asRecord(params))),
            asRecord(params)
          ),
        };
      } catch (caught) {
        const message = caught instanceof Error ? caught.message : String(caught);
        return { ok: false, error: { code: HOST_ERROR_CODES.internalError, message } };
      }
    },
    onNotification(listener) {
      listeners.add(listener);
      if (listeners.size === 1) unsubscribeUpstream = subscribeUpstream();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) unsubscribeUpstream();
      };
    },
  };
}

const notServed = (method: string): HostBridgeResponse => ({
  ok: false,
  error: { code: HOST_ERROR_CODES.methodNotFound, message: `Not faked: ${method}` },
});

function createFakeRemote(
  options: FakeRemoteHostOptions,
  deliver: (delivery: HostNotificationDelivery) => void,
  announce: () => void
) {
  const { hostId } = options;
  let state: boolean | 'connecting' = options.connected ?? true;
  let exact: HostConnectionState | null = options.state ?? null;
  let installConsent = options.installConsent ?? false;
  const held = new Map<string, Promise<void>>();
  const seqs = new Map<string, number>();
  const subscribed = new Set<string>();
  const controls: FakeRemoteHost = {
    hostId,
    requests: [],
    sessions: [...(options.sessions ?? [])],
    setConnected(next) {
      if (next === state && exact === null) return;
      state = next;
      exact = null;
      if (next !== true) subscribed.clear();
      announce();
    },
    setInstallConsent(consent) {
      installConsent = consent;
      announce();
    },
    setState(next) {
      exact = next;
      if (next.status !== 'connected') subscribed.clear();
      announce();
    },
    hold(method) {
      let release = () => {};
      held.set(method, new Promise<void>(resolve => (release = resolve)));
      return () => {
        held.delete(method);
        release();
      };
    },
    notify(method, params) {
      deliver({ hostId, notification: hostNotification(method, params) });
    },
    emitStreamEvent(event) {
      const seq = (seqs.get(event.sessionId) ?? 0) + 1;
      seqs.set(event.sessionId, seq);
      if (subscribed.has(event.sessionId)) {
        controls.notify('session/event', { sessionId: event.sessionId, seq, epoch: TEST_EPOCH, event });
      }
    },
  };
  const cursorOf = (sessionId: string) => ({ epoch: TEST_EPOCH, seq: seqs.get(sessionId) ?? 0 });
  const entry = (): HostEntry => ({
    hostId,
    label: options.label ?? hostId,
    kind: 'remote',
    installConsent,
    state:
      exact ??
      (state === true
        ? { status: 'connected', info: fakeHostInfo(hostId, options.capabilities), latencyMs: 1 }
        : state === 'connecting'
          ? { status: 'connecting' }
          : { status: 'offline', reason: 'unreachable', lastSeenAt: null }),
  });
  const request = async (method: string, params: Record<string, unknown>): Promise<HostBridgeResponse> => {
    controls.requests.push({ method, params });
    const gate = held.get(method);
    if (gate) await gate;
    // A host awaiting sign-in is up, and serves the sign-in method alone.
    const servesSignIn = method === 'host/auth/start' && entry().state.status === 'needsSignIn';
    if (entry().state.status !== 'connected' && !servesSignIn) {
      return { ok: false, error: { code: HOST_ERROR_CODES.capabilityUnavailable, message: `${hostId} is offline` } };
    }
    if (options.failing?.includes(method)) {
      return { ok: false, error: { code: HOST_ERROR_CODES.internalError, message: `${method} failed` } };
    }
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : null;
    switch (method) {
      case 'session/page': {
        const all = [...controls.sessions].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        return { ok: true, result: pageSessions(all, sessionPageRequestSchema.parse(params)) };
      }
      case 'session/statuses':
        return { ok: true, result: { statuses: [...(options.statuses ?? [])] } };
      case 'taskDecision/list':
        return { ok: true, result: { decisions: [] } };
      case 'session/subscribe':
        if (!sessionId) return notServed(method);
        subscribed.add(sessionId);
        return { ok: true, result: { cursor: cursorOf(sessionId) } };
      case 'session/unsubscribe':
        if (sessionId) subscribed.delete(sessionId);
        return { ok: true, result: {} };
    }
    const answered = options.answer?.(method, params);
    return answered === undefined ? notServed(method) : { ok: true, result: answered };
  };
  return { controls, entry, request };
}
