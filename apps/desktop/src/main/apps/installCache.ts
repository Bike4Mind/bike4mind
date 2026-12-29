import {
  isAppId,
  readInstalledAppForClient,
  type AppContentHash,
  type AppId,
  type InstalledAppForClient,
} from '@bike4mind/common';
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
const StoredScopeSchema = z.object({ records: z.array(z.unknown()), removed: z.array(z.string()) });
const StoredCacheSchema = z.object({ version: z.literal(2), scopes: z.record(z.string(), StoredScopeSchema) });

type StoredScope = z.infer<typeof StoredScopeSchema>;
type ScopeEntry = { stored: StoredScope; entries: InstalledAppForClient[] };

/**
 * This device's copy of each signed-in account's install records. The server owns them; this is
 * only what the list shows between refreshes and what a running app's `app.info` reads. Each
 * session scope (environment + account) has its own section, like each has its own partitions
 * (appSlot.ts): another account's records are never shown or compared against, and switching
 * account leaves them, and the local data they own, as they were.
 *
 * A scope also remembers which revoked apps it has already removed locally (data wiped, partition
 * scheduled for deletion), so a revoked record that stays on the server is acted on once, not every
 * refresh. Only ids still revoked are remembered: a reinstall clears the mark, so a later revoke is
 * acted on again.
 */
export class InstallCache {
  private readonly scopes = new Map<string, ScopeEntry>();

  constructor(private readonly file: PrivateFile) {}

  async load(): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse((await this.file.read()) ?? 'null');
    } catch {
      parsed = null;
    }
    const stored = StoredCacheSchema.safeParse(parsed);
    this.scopes.clear();
    if (!stored.success) return;
    for (const [scope, section] of Object.entries(stored.data.scopes)) {
      this.scopes.set(scope, { stored: section, entries: section.records.map(readInstalledAppForClient) });
    }
  }

  /** The cached entries for `scope`. */
  list(scope: string): readonly InstalledAppForClient[] {
    return this.scopes.get(scope)?.entries ?? [];
  }

  find(scope: string, appId: AppId): InstalledAppForClient | undefined {
    return this.list(scope).find(entry => appIdOfEntry(entry) === appId);
  }

  /** Every bundle hash a live record of any scope pins: what the shared bundle store must keep. */
  pinnedHashes(): Set<AppContentHash> {
    const hashes = new Set<AppContentHash>();
    for (const { entries } of this.scopes.values()) {
      for (const entry of entries) {
        if (entry.compatibility === 'supported' && entry.record.status.state !== 'revoked') {
          hashes.add(entry.record.bundle_hash);
        }
      }
    }
    return hashes;
  }

  /**
   * Replace `scope`'s section with a fresh server list. Returns the apps this device should now
   * remove locally: those newly revoked, and those that were listed before and are gone.
   */
  async replace(scope: string, rawRecords: readonly unknown[]): Promise<AppId[]> {
    const previous = this.scopes.get(scope);
    const previousIds = previous ? previous.entries.map(appIdOfEntry).filter(isAppId) : [];
    const alreadyRemoved = new Set(previous?.stored.removed ?? []);

    const entries = rawRecords.map(readInstalledAppForClient);
    const currentIds = new Set<string>(entries.map(appIdOfEntry).filter(isAppId));
    const revoked = new Set(
      entries
        .filter(entry => stateOfEntry(entry) === 'revoked')
        .map(appIdOfEntry)
        .filter(isAppId)
    );
    const vanished = previousIds.filter(appId => !currentIds.has(appId));
    const toRemove = [...new Set([...revoked, ...vanished])].filter(appId => !alreadyRemoved.has(appId));

    this.scopes.set(scope, {
      entries,
      stored: {
        records: [...rawRecords],
        removed: [...alreadyRemoved].filter(appId => isAppId(appId) && revoked.has(appId)),
      },
    });
    await this.save();
    return toRemove;
  }

  /** Add the record an install answered with, ahead of the next list. */
  async add(scope: string, appId: AppId, rawRecord: unknown): Promise<void> {
    const section = this.scopes.get(scope) ?? { stored: { records: [], removed: [] }, entries: [] };
    if (section.entries.some(entry => appIdOfEntry(entry) === appId)) return;
    this.scopes.set(scope, {
      entries: [...section.entries, readInstalledAppForClient(rawRecord)],
      stored: { ...section.stored, records: [...section.stored.records, rawRecord] },
    });
    await this.save();
  }

  /** Forget an uninstalled app's record ahead of the next list; its removed mark stays. */
  async drop(scope: string, appId: AppId): Promise<void> {
    const section = this.scopes.get(scope);
    if (!section) return;
    const kept = section.entries.map(entry => appIdOfEntry(entry) !== appId);
    section.entries = section.entries.filter((_, index) => kept[index]);
    section.stored = { ...section.stored, records: section.stored.records.filter((_, index) => kept[index]) };
    await this.save();
  }

  async markRemoved(scope: string, appId: AppId): Promise<void> {
    const section = this.scopes.get(scope);
    if (!section || section.stored.removed.includes(appId)) return;
    section.stored = { ...section.stored, removed: [...section.stored.removed, appId] };
    await this.save();
  }

  private async save(): Promise<void> {
    const scopes = Object.fromEntries([...this.scopes].map(([scope, { stored }]) => [scope, stored]));
    await this.file.write(JSON.stringify({ version: 2, scopes }));
  }
}
