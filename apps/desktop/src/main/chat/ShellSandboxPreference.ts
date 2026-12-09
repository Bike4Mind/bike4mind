import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { ChatApprovalMode, ShellSandboxSetting } from '@shared/chat';
import { sandboxAvailable } from './tools/sandbox';

/**
 * The Settings switch that runs agent shell commands in the macOS sandbox (tools/sandboxRouting.ts).
 * Until the user chooses, it follows the chat's approval mode (on in Approve for me, off otherwise, see
 * `effectiveShellSandbox`). A file that exists but cannot be read counts as an explicit off, so a read failure
 * never changes what commands can do.
 */
export class ShellSandboxPreference {
  private choice: boolean | undefined | null = null;

  constructor(
    private readonly filePath: string,
    private readonly available: () => boolean = sandboxAvailable
  ) {}

  /** The user's explicit choice, or undefined while they have made none. */
  async read(): Promise<boolean | undefined> {
    if (this.choice !== null) return this.choice;
    try {
      const stored = (JSON.parse(await readFile(this.filePath, 'utf8')) as { enabled?: unknown } | null)?.enabled;
      this.choice = typeof stored === 'boolean' ? stored : undefined;
    } catch (error) {
      this.choice = (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : false;
    }
    return this.choice;
  }

  async setting(): Promise<ShellSandboxSetting> {
    const choice = await this.read();
    return { enabled: choice === true, explicit: choice !== undefined, available: this.available() };
  }

  /** `null` clears the choice; anything but a literal `true` or `null` records an off. */
  async record(next: unknown): Promise<ShellSandboxSetting> {
    if (next === null) {
      await rm(this.filePath, { force: true });
      this.choice = undefined;
      return { enabled: false, explicit: false, available: this.available() };
    }
    const enabled = next === true;
    await mkdir(dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify({ enabled }, null, 2), { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, this.filePath);
    this.choice = enabled;
    return { enabled, explicit: true, available: this.available() };
  }
}

/** Whether a chat's shell commands run in the sandbox: the user's explicit choice, else on in Approve for me. */
export function effectiveShellSandbox(choice: boolean | undefined, mode: ChatApprovalMode | undefined): boolean {
  return choice ?? mode === 'auto';
}
