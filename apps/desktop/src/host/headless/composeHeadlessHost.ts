import type { AuthState } from '@shared/auth';
import type { HostCapability } from '@shared/hostProtocol';
import { createHeadlessHostAuth, type HeadlessHostAuth, type HeadlessHostAuthOptions } from '../auth/HeadlessHostAuth';
import { ensurePrivateDirectory } from '../auth/privateDirectory';
import type { HostEnvironment, HostEventSink } from '../ports';
import type { HostServer } from '../server';
import type { HostRuntime } from '../HostRuntime';
import { join } from 'node:path';
import { LocalHistory } from '../../main/chat/LocalHistory';
import { sessionScopeForChat, sessionScopeKey } from '../../main/chat/sessionScope';
import { composeHost } from '../composeHost';
import { loadHostId } from '../hostIdentity';
import type { HostLogger } from './logging';

/**
 * What the headless host offers. It leaves out everything that needs a desktop session or a
 * feature not composed here (see composeHeadlessHost), so a client can hide those controls.
 */
export const HEADLESS_HOST_CAPABILITIES = [
  'queue',
  'backgroundProcesses',
  'attachments',
  'sessionSettings',
  'turnRevision',
  'sessionActions',
  'clientRequests',
  'localUsage',
  'turnCursor',
  'skills',
  'folderCreate',
  'history',
] as const satisfies readonly HostCapability[];

export type HeadlessHostOptions = {
  /** Holds every store of this host; created 0700. Never the Desktop app's own data folder. */
  dataDirectory: string;
  homeDirectory: string;
  /** This build's version, reported in host/info and sent as the sign-in user agent. */
  version: string;
  logger: HostLogger;
  /** Seams for tests; a real host uses the device flow and API client AuthService builds. */
  auth?: Pick<HeadlessHostAuthOptions, 'createDeviceFlowClient' | 'createApiClient'>;
};

export type HeadlessHost = {
  readonly hostId: string;
  readonly server: HostServer;
  readonly runtime: HostRuntime;
  readonly auth: HeadlessHostAuth;
  /** Stops the server, the runtime's work and the auth timers. */
  dispose(): void;
};

// The runtime's pushes all reach clients through the relay; there is no app window to send them to.
const noWindowSink: HostEventSink = {
  streamEvent: () => undefined,
  sessionSummary: () => undefined,
  sessionStatus: () => undefined,
  queueChanged: () => undefined,
  taskDecisions: () => undefined,
  loopChanged: () => undefined,
};

/** The index is kept per account and server, like the sessions it was built from. */
function historyScopeKey(auth: Pick<HeadlessHostAuth, 'getState'>): string | null {
  const scope = sessionScopeForChat(auth.getState());
  return scope ? sessionScopeKey(scope) : null;
}

/**
 * Builds the host runtime with no Electron and serves it over the host protocol. Composed:
 * chat, stop, approvals and questions (the permission stack), the queue, background processes,
 * attachments (stored as sent, without image shrinking), the hosted model catalog, skills and
 * the local search history (sessions only: no browser pages are captured here).
 * Left out: browser, simulator, 3D model, media and video, MCP, local model servers,
 * pull request monitoring and Studio. Screen capture is reached through a connected app window.
 */
export async function composeHeadlessHost(options: HeadlessHostOptions): Promise<HeadlessHost> {
  const { dataDirectory, homeDirectory, version, logger } = options;
  await ensurePrivateDirectory(dataDirectory);
  const hostId = await loadHostId(dataDirectory);

  const authListeners = new Set<(state: AuthState) => void>();
  const auth = createHeadlessHostAuth({
    dataDirectory,
    logger,
    userAgent: `b4m-host/${version}`,
    onStateChanged: state => {
      for (const listener of authListeners) listener(state);
    },
    ...options.auth,
  });
  await auth.initialize();

  const environment: HostEnvironment = {
    dataDirectory,
    homeDirectory,
    appName: 'Bike4Mind Host',
    platform: process.platform,
  };
  const host = composeHost({
    environment,
    auth,
    logger,
    control: {
      hostId: async () => hostId,
      version,
      homeDirectory,
      capabilities: HEADLESS_HOST_CAPABILITIES,
      account: () => auth.status().account,
      // Only the wire fields: `credentialsReset` stays in-process until the protocol carries it.
      startSignIn: async () => {
        const { verificationUrl, userCode, expiresAt } = await auth.startSignIn();
        return { verificationUrl, userCode, expiresAt };
      },
      // A failed switch leaves the host on its old server, which the client shows as a mismatch.
      useEnvironment: apiUrl =>
        auth.useEnvironment(apiUrl).catch((error: unknown) => {
          logger.warn(
            `AUTH: could not switch the host to ${apiUrl}: ${error instanceof Error ? error.message : String(error)}`
          );
        }),
      onAuthStateChanged: listener => {
        authListeners.add(listener);
        return () => authListeners.delete(listener);
      },
    },
    // No local model servers on this host: the hosted list is the whole catalog.
    models: { local: { models: async () => [] } },
    events: noWindowSink,
    optional: {
      history: changed =>
        new LocalHistory(join(dataDirectory, 'local-history.sqlite'), () => historyScopeKey(auth), changed),
    },
  });

  return {
    hostId,
    server: host.server,
    runtime: host.runtime,
    auth,
    dispose: () => {
      host.dispose();
      auth.dispose();
    },
  };
}
