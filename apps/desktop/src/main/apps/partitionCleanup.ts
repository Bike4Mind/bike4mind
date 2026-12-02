import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isAppId, type AppId } from '@bike4mind/common';
import type { PrivateFile } from '../privateFile';
import { appPartitionDirectoryName } from './appSessions';

/**
 * Electron cannot delete a partition, and Chromium holds its directory open while the session
 * lives. So uninstall clears the session's data now and lists the app here; the next launch
 * deletes `<userData>/Partitions/app-<appId>` before any app session exists (runPending must be
 * awaited before the runtime creates one).
 */
export class PartitionCleanup {
  private pending: Set<AppId> | null = null;

  constructor(
    private readonly file: PrivateFile,
    private readonly partitionsDirectory: string
  ) {}

  /** Delete every scheduled partition directory. Returns the apps whose directory is gone. */
  async runPending(): Promise<AppId[]> {
    const pending = await this.load();
    const deleted: AppId[] = [];
    for (const appId of [...pending]) {
      try {
        await rm(join(this.partitionsDirectory, appPartitionDirectoryName(appId)), { recursive: true, force: true });
        pending.delete(appId);
        deleted.push(appId);
      } catch (error) {
        // Left listed, so the next launch tries again; an undeletable directory is not a reason
        // to stop the app starting.
        console.warn(`INSTALLED APPS: could not delete the partition of ${appId}: ${String(error)}`);
      }
    }
    await this.save();
    return deleted;
  }

  async schedule(appId: AppId): Promise<void> {
    (await this.load()).add(appId);
    await this.save();
  }

  /** The app is in use again this run (a reinstall under the same id): keep its partition. */
  async cancel(appId: AppId): Promise<void> {
    const pending = await this.load();
    if (!pending.delete(appId)) return;
    await this.save();
  }

  private async load(): Promise<Set<AppId>> {
    if (this.pending) return this.pending;
    let stored: unknown;
    try {
      stored = JSON.parse((await this.file.read()) ?? '[]');
    } catch {
      stored = [];
    }
    this.pending = new Set(Array.isArray(stored) ? stored.filter(isAppId) : []);
    return this.pending;
  }

  private async save(): Promise<void> {
    await this.file.write(JSON.stringify([...(this.pending ?? [])]));
  }
}
