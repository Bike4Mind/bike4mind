import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { PrOption } from '@shared/pullRequest';
import { parsePrAutomationDefaults, type PrAutomationDefaults } from '@shared/prAutomationDefaults';

/** The Settings defaults for a newly bound PR's automations; app-wide, like auto-fix-attempts.json. */
export class PrAutomationDefaultsPreference {
  private defaults: PrAutomationDefaults | null = null;
  private writes: Promise<unknown> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async read(): Promise<PrAutomationDefaults> {
    if (this.defaults !== null) return this.defaults;
    let stored: unknown;
    try {
      stored = JSON.parse(await readFile(this.filePath, 'utf8'));
    } catch {
      stored = undefined;
    }
    this.defaults = parsePrAutomationDefaults(stored);
    return this.defaults;
  }

  /** Serialised, so two quick toggles cannot each write over the other. */
  record(option: PrOption, enabled: boolean): Promise<PrAutomationDefaults> {
    const next = this.writes.then(async () => {
      const merged: PrAutomationDefaults = { ...(await this.read()), [option]: enabled === true };
      await mkdir(dirname(this.filePath), { recursive: true });
      const temporary = `${this.filePath}.${randomUUID()}.tmp`;
      await writeFile(temporary, JSON.stringify(merged, null, 2), { encoding: 'utf8', mode: 0o600 });
      await rename(temporary, this.filePath);
      this.defaults = merged;
      return merged;
    });
    this.writes = next.catch(() => undefined);
    return next;
  }
}
