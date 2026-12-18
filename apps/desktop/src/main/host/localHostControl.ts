import { randomUUID } from 'node:crypto';
import type { AuthState } from '@shared/auth';
import { KNOWN_HOST_CAPABILITIES } from '@shared/hostProtocol';
import { loadHostId } from '../../host/hostIdentity';
import { accountOf, type HostControlOptions } from '../../host/server';

export type LocalHostControlOptions = {
  auth: { getState(): AuthState };
  onAuthStateChanged(listener: (state: AuthState) => void): () => void;
  dataDirectory: string;
  homeDirectory: string;
  version: string;
  log(message: string): void;
};

/**
 * This machine's Desktop as a host, as composeHost's `control`. It offers every capability the
 * protocol names (composeHost drops any whose native piece is missing), and it signs in through
 * its own window, so `host/auth/start` is refused rather than started here.
 *
 * Local chat goes through the host handshake, so an unreadable `host-id` must not take it offline:
 * the host runs under an id made for this launch instead, and the next launch reads the file again.
 */
export function localHostControl(options: LocalHostControlOptions): HostControlOptions {
  let hostId: Promise<string> | null = null;
  return {
    hostId: () => {
      hostId ??= loadHostId(options.dataDirectory).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        options.log(`HOST: using an id for this launch only, the host id could not be read: ${message}`);
        return randomUUID();
      });
      return hostId;
    },
    version: options.version,
    homeDirectory: options.homeDirectory,
    capabilities: KNOWN_HOST_CAPABILITIES,
    account: () => accountOf(options.auth.getState()),
    onAuthStateChanged: options.onAuthStateChanged,
  };
}
