import { localUsageReadFailed, type LocalUsageResult, type UsageWindowId } from '@shared/usage';
import type { HostClient } from '@shared/hostClient';

export const LOCAL_USAGE_UNAVAILABLE = 'Local model usage is not available on this host.';
export const LOCAL_HOST_NOT_CONNECTED = "This computer's sessions are not connected yet; try again in a moment.";

export type LocalUsageReaderDeps = {
  client: Pick<HostClient, 'request'>;
  hostId: string;
  connected(): boolean;
  /** Whether the connected host serves usage/local (capability `localUsage`). */
  serves(): boolean;
};

/**
 * Local model usage as the local host counts it. The host scans and caches; this only asks, so
 * the answer is the same with the host in this process or in the daemon.
 */
export class LocalUsageReader {
  constructor(private readonly deps: LocalUsageReaderDeps) {}

  async usage(window: UsageWindowId, force: boolean): Promise<LocalUsageResult> {
    if (!this.deps.connected()) return { ok: false, error: LOCAL_HOST_NOT_CONNECTED };
    if (!this.deps.serves()) return { ok: false, error: LOCAL_USAGE_UNAVAILABLE };
    try {
      return await this.deps.client.request(this.deps.hostId, 'usage/local', { window, ...(force ? { force } : {}) });
    } catch (error) {
      return { ok: false, error: localUsageReadFailed(error instanceof Error ? error.message : String(error)) };
    }
  }
}
