import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { PrivateFile } from '../privateFile';
import { parseAppSlotKey, type AppSlot } from './appSlot';

/**
 * Electron cannot delete a partition, and Chromium holds its directory open while the session
 * lives. So uninstall clears the session's data now and lists the app here; the next launch
 * deletes `<userData>/Partitions/<slot key>` before any app session exists (runPending must be
 * awaited before the runtime creates one).
 */
export class PartitionCleanup {
  private pending: Set<string> | null = null;

  constructor(
    private readonly file: PrivateFile,
    private readonly partitionsDirectory: string
  ) {}

  /** Delete every scheduled partition directory. Returns the slot keys whose directory is gone. */
  async runPending(): Promise<string[]> {
    const pending = await this.load();
    const deleted: string[] = [];
    for (const key of [...pending]) {
      try {
        await rm(join(this.partitionsDirectory, key), { recursive: true, force: true });
        pending.delete(key);
        deleted.push(key);
      } catch (error) {
        // Left listed, so the next launch tries again; an undeletable directory is not a reason
        // to stop the app starting.
        console.warn(`INSTALLED APPS: could not delete the partition ${key}: ${String(error)}`);
      }
    }
    await this.save();
    return deleted;
  }

  async schedule(slot: AppSlot): Promise<void> {
    (await this.load()).add(slot.key);
    await this.save();
  }

  /** The app is in use again this run (a reinstall under the same id): keep its partition. */
  async cancel(slot: AppSlot): Promise<void> {
    const pending = await this.load();
    if (!pending.delete(slot.key)) return;
    await this.save();
  }

  private async load(): Promise<Set<string>> {
    if (this.pending) return this.pending;
    let stored: unknown;
    try {
      stored = JSON.parse((await this.file.read()) ?? '[]');
    } catch {
      stored = [];
    }
    // Only names this module writes; anything else in the file is never turned into a path.
    const keys = Array.isArray(stored) ? stored.filter((key): key is string => typeof key === 'string') : [];
    this.pending = new Set(keys.filter(key => parseAppSlotKey(key) !== null));
    return this.pending;
  }

  private async save(): Promise<void> {
    await this.file.write(JSON.stringify([...(this.pending ?? [])]));
  }
}
