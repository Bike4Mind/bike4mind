import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseLocalImageEndpoint } from '@shared/localImageEndpoint';

/** The Settings local image server; app-wide. Reads as unset until main points it at its file (`useFile`). */
export class LocalImageEndpointPreference {
  private filePath: string | null = null;
  private endpoint: string | null | undefined;

  useFile(filePath: string): void {
    this.filePath = filePath;
    this.endpoint = undefined;
  }

  async read(): Promise<string | null> {
    if (this.endpoint !== undefined) return this.endpoint;
    if (!this.filePath) return null;
    let endpoint: string | null;
    try {
      const stored = (JSON.parse(await readFile(this.filePath, 'utf8')) as { endpoint?: unknown } | null)?.endpoint;
      endpoint = parseLocalImageEndpoint(stored);
    } catch {
      endpoint = null;
    }
    this.endpoint = endpoint;
    return endpoint;
  }

  /** Throws a user-facing message for anything that is not an http(s) URL; empty clears it. */
  async record(next: unknown): Promise<string | null> {
    const endpoint = parseLocalImageEndpoint(next);
    if (!this.filePath) throw new Error('Settings are not ready yet.');
    await mkdir(dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify({ endpoint }, null, 2), { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, this.filePath);
    this.endpoint = endpoint;
    return endpoint;
  }
}

export const localImageEndpoint = new LocalImageEndpointPreference();
