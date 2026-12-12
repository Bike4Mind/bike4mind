import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isCoreNewer } from '@shared/whatsNewNotes';

export interface WhatsNewRecord {
  /** The version the previous launch ran, or null before any launch was recorded. */
  lastRunVersion: string | null;
  /** The highest version whose after-update card was dismissed or opened. */
  seenVersion: string | null;
}

/** The seam registerWhatsNew remembers launches and seen cards through. */
export interface WhatsNewMemory {
  read(): Promise<WhatsNewRecord>;
  recordLastRun(version: string): Promise<void>;
  recordSeen(version: string): Promise<void>;
}

const EMPTY: WhatsNewRecord = { lastRunVersion: null, seenVersion: null };

function versionField(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * The last-run version and the seen after-update card, in one small file.
 *
 * Same atomic write as DismissedUpdatePreference. Writes are chained so a "seen" recorded while
 * the startup "last run" write is in flight does not read the old file and drop it.
 */
export class WhatsNewPreference implements WhatsNewMemory {
  private pending: Promise<unknown> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async read(): Promise<WhatsNewRecord> {
    let stored: unknown;
    try {
      stored = JSON.parse(await readFile(this.filePath, 'utf8'));
    } catch {
      return { ...EMPTY };
    }
    if (typeof stored !== 'object' || stored === null) return { ...EMPTY };
    const record = stored as Record<string, unknown>;
    return { lastRunVersion: versionField(record.lastRunVersion), seenVersion: versionField(record.seenVersion) };
  }

  recordLastRun(version: string): Promise<void> {
    const lastRunVersion = version.trim();
    if (!lastRunVersion) return Promise.resolve();
    return this.update(record => ({ ...record, lastRunVersion }));
  }

  /** Keeps the higher of the stored and the given version, so an older build cannot re-arm a card. */
  recordSeen(version: string): Promise<void> {
    const seen = version.trim();
    if (!seen) return Promise.resolve();
    return this.update(record =>
      record.seenVersion !== null && !isCoreNewer(seen, record.seenVersion) ? record : { ...record, seenVersion: seen }
    );
  }

  private update(change: (record: WhatsNewRecord) => WhatsNewRecord): Promise<void> {
    const next = this.pending.then(async () => this.write(change(await this.read())));
    this.pending = next.catch(() => undefined);
    return next;
  }

  private async write(record: WhatsNewRecord): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.tmp`;
    await writeFile(temporary, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, this.filePath);
  }
}
