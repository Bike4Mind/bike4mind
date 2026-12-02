import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { ShellSandboxSetting } from '@shared/chat';
import { sandboxAvailable } from './tools/sandbox';

/**
 * The Settings switch that runs agent shell commands in the macOS sandbox (tools/sandboxRouting.ts).
 * Off until the user turns it on, and off whenever the file cannot be read: the sandbox changes what
 * commands can do, so it is never switched on by a read failure.
 */
export class ShellSandboxPreference {
  private enabled: boolean | null = null;

  constructor(
    private readonly filePath: string,
    private readonly available: () => boolean = sandboxAvailable
  ) {}

  async read(): Promise<boolean> {
    if (this.enabled !== null) return this.enabled;
    let stored: unknown;
    try {
      stored = (JSON.parse(await readFile(this.filePath, 'utf8')) as { enabled?: unknown } | null)?.enabled;
    } catch {
      stored = undefined;
    }
    this.enabled = stored === true;
    return this.enabled;
  }

  async setting(): Promise<ShellSandboxSetting> {
    return { enabled: await this.read(), available: this.available() };
  }

  async record(next: unknown): Promise<ShellSandboxSetting> {
    const enabled = next === true;
    await mkdir(dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify({ enabled }, null, 2), { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, this.filePath);
    this.enabled = enabled;
    return { enabled, available: this.available() };
  }
}
