import { join } from 'node:path';
import type { HostCapability } from '@shared/hostProtocol';
import { currentBillingPayer } from '../main/account/billingPayer';
import { AttachmentStore } from '../main/chat/AttachmentStore';
import type { ShrinkImage } from '../main/chat/attachments';
import type { ChatServiceLogger } from '../main/chat/ChatService';
import { MessageIndexer } from '../main/chat/MessageIndexer';
import { createMessageSearchPreference, type MessageSearchPreference } from '../main/chat/messageSearchPreference';
import { ModelCatalog, type ModelCatalogDeps } from '../main/chat/ModelCatalog';
import { resolveMessageSearch } from '@shared/messageSearch';
import { clientScreenCapturer } from './clientScreenCapturer';
import { HostRuntime } from './HostRuntime';
import { detectNativePieces, type NativePieces } from './nativePieces';
import { createHostPermissionStack, type HostPermissionStack } from './permissionStack';
import type {
  HostAuth,
  HostCollaborators,
  HostEnvironment,
  HostEventSink,
  HostHooks,
  HostMachineTools,
  HostProtection,
} from './ports';
import { hostProtectedLocations } from './protection';
import { ClientRequestRouter } from './server/ClientRequestRouter';
import { createHostControl, HostEventRelay, HostServer, type HostControlOptions } from './server';

/**
 * Collaborators only the Desktop app builds so far, passed through to the runtime as they are.
 * Each surface PR that moves one into composeHost deletes its field here, so this shrinks to
 * nothing as the app stops composing host pieces of its own.
 */
export type AppCollaborators = Pick<
  HostCollaborators,
  | 'composerDrafts'
  | 'modelSettings'
  | 'spawnLocation'
  | 'capabilities'
  | 'media'
  | 'bob'
  | 'videoJobs'
  | 'directModes'
  | 'productionMedia'
  | 'sidebarSections'
  | 'mcp'
  | 'local'
  | 'artifacts'
  | 'spareWorktrees'
  | 'discardUnsentWebNotebook'
  | 'webProjectIdFor'
  | 'onWebProjectMissing'
  | 'pullRequests'
  | 'modelServerNames'
>;

/**
 * The machine tools that need a desktop session. The simulator goes through `optional`, and the
 * screen is not passed at all: composeHost reaches it through a connected app window.
 */
export type AppMachineTools = Omit<HostMachineTools, 'simulator' | 'screen' | 'clientTools'>;

/** Pieces a host may run without; see nativePieces.ts. */
export type OptionalHostPieces = {
  /**
   * A store that fails to open leaves history off rather than failing the host. `changed` is the
   * index's change signal; the host fans it out to its clients. `messagesEnabled` is the app-wide
   * "search message text" preference, which gates capturing chat messages.
   */
  history?(changed: () => void, messagesEnabled: () => boolean): NonNullable<HostCollaborators['history']>;
  /** Offered only where the simulator toolchain exists. */
  simulator?: NonNullable<HostMachineTools['simulator']>;
  /** True when node-pty can be found; see NativePieceProbes.resolvePty. */
  resolvePty?(): boolean;
};

export type ComposeHostOptions = {
  environment: HostEnvironment;
  auth: HostAuth;
  logger: ChatServiceLogger;
  /** The shell's `host/*` side; its capabilities lose any whose native piece is missing. */
  control: HostControlOptions;
  /** Without it, attachments are stored as sent and only the byte cap applies. */
  shrinkImage?: ShrinkImage;
  models: {
    /** Local model servers behind the catalog; a host without them lists none. */
    local: NonNullable<ConstructorParameters<typeof ModelCatalog>[1]>;
    changed?: ModelCatalogDeps['changed'];
  };
  /** The shell's own reaction to the runtime's pushes; clients get them through the server either way. */
  events: HostEventSink;
  machine?: AppMachineTools;
  collaborators?: AppCollaborators;
  hooks?: HostHooks;
  optional?: OptionalHostPieces;
};

export type ComposedHost = {
  readonly runtime: HostRuntime;
  readonly server: HostServer;
  /** The runtime's own sink, so a change the shell makes outside the runtime reaches clients too. */
  readonly events: HostEventSink;
  readonly protection: HostProtection;
  readonly skills: HostPermissionStack['skills'];
  readonly permissions: HostPermissionStack['permissions'];
  readonly projectTrust: HostPermissionStack['projectTrust'];
  readonly attachments: AttachmentStore;
  readonly models: ModelCatalog;
  readonly history: HostCollaborators['history'];
  readonly messageSearch: MessageSearchPreference;
  /** Stops the server, the runtime's work, the uploads and the permission stack, in that order. */
  dispose(): void;
};

/** Capabilities that need a native piece; a host without the piece does not advertise them. */
const CAPABILITY_NEEDS: Partial<Record<HostCapability, keyof NativePieces>> = { terminals: 'pty' };

function availableCapabilities(
  capabilities: readonly HostCapability[],
  native: NativePieces,
  logger: ChatServiceLogger
): readonly HostCapability[] {
  return capabilities.filter(capability => {
    const piece = CAPABILITY_NEEDS[capability];
    if (piece === undefined || native[piece]) return true;
    logger.warn(`HOST: not offering ${capability}, ${piece} is missing`);
    return false;
  });
}

function openHistory(
  options: ComposeHostOptions,
  changed: () => void,
  messagesEnabled: () => boolean
): HostCollaborators['history'] {
  const create = options.optional?.history;
  if (!create) return undefined;
  // History is an opt-in, rebuildable index: an unopenable file must not take chat down with it.
  try {
    return create(changed, messagesEnabled);
  } catch (err) {
    options.logger.warn(`CHAT: local history is unavailable: ${err instanceof Error ? err.message : err}`);
    return undefined;
  }
}

/**
 * The one place a host is composed: the runtime, its shared collaborators and the protocol
 * server over it. Desktop and the headless host differ only in what they pass in, and nothing
 * here may import Electron (see electronFree.test.ts).
 */
export function composeHost(options: ComposeHostOptions): ComposedHost {
  const { environment, auth, logger } = options;
  const native = detectNativePieces({ platform: environment.platform, resolvePty: options.optional?.resolvePty });
  const protection = hostProtectedLocations(environment, logger);
  const { projectTrust, skills, permissions } = createHostPermissionStack({ environment, protection, auth, logger });
  const attachmentsDirectory = join(environment.dataDirectory, 'attachments');
  const attachments = new AttachmentStore(attachmentsDirectory, logger, options.shrinkImage);
  const models = new ModelCatalog(
    {
      logger,
      getApiClient: () => auth.getApiClient(),
      getEnvironmentUrl: () => auth.getState().environment.url,
      getUserId: () => auth.getState().user?.id ?? null,
      // The payer sendLinkedTurn names, so the synced chat picker lists what the turn is admitted under.
      getBillingOrgId: async () => (await currentBillingPayer()).organization_id ?? null,
      ...(options.models.changed ? { changed: options.models.changed } : {}),
    },
    options.models.local
  );
  const simulator = native.simulator ? options.optional?.simulator : undefined;

  // Tools that need an app window ask through this; it is the server's, so they reach its clients.
  const clientRequests = new ClientRequestRouter();
  const relay = new HostEventRelay(error => logger.warn(`HOST: a protocol listener failed: ${String(error)}`));
  const events = relay.tee(options.events);
  const messageSearch = createMessageSearchPreference(environment.dataDirectory);
  const messageSearchLoaded = messageSearch.load();
  const history = openHistory(
    options,
    () => events.historyChanged?.(),
    () => resolveMessageSearch(messageSearch.current().messageSearch)
  );
  // Built before the runtime so it can be passed in; it reaches the store only once one exists.
  const indexer =
    history &&
    new MessageIndexer({
      history,
      store: { list: () => runtime.store.list(), get: id => runtime.store.get(id) },
      preference: messageSearch,
      progress: progress => events.historyIndexing?.(progress),
      stateChanged: state => events.messageSearchChanged?.(state),
      warn: message => logger.warn(message),
    });
  // Annotated: indexer's store closures reference runtime, an inference cycle classic tsc rejects (TS7022).
  const runtime: HostRuntime = new HostRuntime({
    environment,
    events,
    auth,
    logger,
    protection,
    machine: {
      ...options.machine,
      ...(simulator ? { simulator } : {}),
      screen: clientScreenCapturer(clientRequests, environment.appName),
      clientTools: clientRequests,
    },
    collaborators: {
      ...options.collaborators,
      attachments,
      models,
      permissions,
      skills,
      ...(history ? { history } : {}),
      ...(indexer ? { messageSearch: indexer } : {}),
      // Attachments sit inside the data directory but hold only what the user attached, so the
      // agent may be given a folder of them to hand to another tool; the file tools still refuse
      // every write there.
      shareableUnderProtected: [attachmentsDirectory],
    },
    ...(options.hooks ? { hooks: options.hooks } : {}),
  });

  const control = createHostControl({
    ...options.control,
    // A host whose index could not open withdraws `history`, so a client can tell.
    capabilities: availableCapabilities(options.control.capabilities, native, logger).filter(
      capability => capability !== 'history' || history !== undefined
    ),
  });
  const server = new HostServer(runtime, relay, logger, control, clientRequests);
  const stopSlackRefresh = options.control.onAuthStateChanged(() => runtime.slackConnection.refreshIfStale());
  if (indexer) {
    runtime.store.setWriteObserver(indexer);
    void messageSearchLoaded.then(() => indexer.start());
  }

  return {
    runtime,
    server,
    events,
    protection,
    skills,
    permissions,
    projectTrust,
    attachments,
    models,
    history,
    messageSearch,
    dispose: () => {
      stopSlackRefresh();
      server.dispose();
      runtime.service.dispose();
      void runtime.uploads?.dispose();
      skills.dispose();
      permissions.dispose();
      runtime.store.setWriteObserver(null);
      indexer?.dispose();
      history?.close();
    },
  };
}
