import { isAppId, readInstalledAppForClient, type AppId, type InstalledAppForClient } from '@bike4mind/common';
import { z } from 'zod';
import type { PrivateFile } from '../privateFile';

/** An entry's app id, whichever way it was read; null when even that was unreadable. */
export function appIdOfEntry(entry: InstalledAppForClient): AppId | null {
  return entry.compatibility === 'supported' ? entry.record.app_id : entry.app_id;
}

export function stateOfEntry(entry: InstalledAppForClient): 'active' | 'disabled' | 'revoked' | 'unknown' {
  return entry.compatibility === 'supported' ? entry.record.status.state : entry.state;
}

// Raw records are kept as the server sent them, so a later build that understands more reads
// them afresh through the tolerant read instead of inheriting this build's verdict.
const StoredCacheSchema = z.object({
  version: z.literal(1),
  scope: z.string(),
  records: z.array(z.unknown()),
  removed: z.array(z.string()),
});

type StoredCache = z.infer<typeof StoredCacheSchema>;

/**
 * This device's copy of the signed-in account's install records. The server owns them; this is
 * only what the list shows between refreshes and what a running app's `app.info` reads. It is
 * keyed by session scope (environment + account), so another account's records are never shown
 * and never compared against.
 *
 * It also remembers which apps it has already removed locally (data wiped, partition scheduled
 * for deletion), so a revoked record that stays on the server is acted on once, not every refresh.
 */
export class InstallCache {
  private stored: StoredCache | null = null;
  private entries: InstalledAppForClient[] = [];

  constructor(private readonly file: PrivateFile) {}

  async load(): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse((await this.file.read()) ?? 'null');
    } catch {
      parsed = null;
    }
    const stored = StoredCacheSchema.safeParse(parsed);
    this.stored = stored.success ? stored.data : null;
    this.entries = this.stored ? this.stored.records.map(readInstalledAppForClient) : [];
  }

  /** The cached entries for `scope`; empty for any other scope. */
  list(scope: string): readonly InstalledAppForClient[] {
    return this.stored?.scope === scope ? this.entries : [];
  }

  find(scope: string, appId: AppId): InstalledAppForClient | undefined {
    return this.list(scope).find(entry => appIdOfEntry(entry) === appId);
  }

  /**
   * Replace the cache with a fresh server list for `scope`. Returns the apps this device should
   * now remove locally: those newly revoked, and those that were listed before and are gone.
   */
  async replace(scope: string, rawRecords: readonly unknown[]): Promise<AppId[]> {
    const sameScope = this.stored?.scope === scope;
    const previousIds = sameScope ? this.entries.map(appIdOfEntry).filter(isAppId) : [];
    const alreadyRemoved = new Set(sameScope ? (this.stored?.removed ?? []) : []);

    const entries = rawRecords.map(readInstalledAppForClient);
    const currentIds = new Set<string>(entries.map(appIdOfEntry).filter(isAppId));
    const revoked = entries
      .filter(entry => stateOfEntry(entry) === 'revoked')
      .map(appIdOfEntry)
      .filter(isAppId);
    const vanished = previousIds.filter(appId => !currentIds.has(appId));
    const toRemove = [...new Set([...revoked, ...vanished])].filter(appId => !alreadyRemoved.has(appId));

    this.entries = entries;
    // Only ids still listed need remembering; a vanished one is not compared against again.
    this.stored = {
      version: 1,
      scope,
      records: [...rawRecords],
      removed: [...alreadyRemoved].filter(appId => currentIds.has(appId)),
    };
    await this.save();
    return toRemove;
  }

  async markRemoved(scope: string, appId: AppId): Promise<void> {
    if (this.stored?.scope !== scope || this.stored.removed.includes(appId)) return;
    this.stored = { ...this.stored, removed: [...this.stored.removed, appId] };
    await this.save();
  }

  private async save(): Promise<void> {
    if (this.stored) await this.file.write(JSON.stringify(this.stored));
  }
}
