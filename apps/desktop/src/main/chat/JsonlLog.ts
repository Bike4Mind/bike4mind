import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

/** Rotated past this, so a long-lived install never grows the file without bound. */
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

/**
 * An append-only JSON-lines file, 0600, rotated to `.1.jsonl` once it would pass `maxBytes`.
 * Shared by the approval log (permissions/ApprovalLog.ts) and the sandbox network log
 * (tools/sandboxProxy.ts).
 *
 * Writes are serialized on one chain, so a rotation never races an append. `append` never
 * rejects: a log that cannot be written must not fail the work it describes, so a failure
 * is reported through `warn` as `<failureMessage>: <error>` and dropped.
 */
export class JsonlLog<T> {
  private chain: Promise<void> = Promise.resolve();

  constructor(
    readonly filePath: string,
    private readonly warn: (message: string) => void,
    private readonly failureMessage: string,
    private readonly maxBytes: number = DEFAULT_MAX_BYTES
  ) {}

  /** The file the previous generation is rotated to: `approval-log.jsonl` -> `approval-log.1.jsonl`. */
  get rotatedPath(): string {
    return this.filePath.endsWith('.jsonl')
      ? `${this.filePath.slice(0, -'.jsonl'.length)}.1.jsonl`
      : `${this.filePath}.1`;
  }

  append(entry: T): Promise<void> {
    this.chain = this.chain.then(() =>
      this.write(entry).catch((error: unknown) => {
        this.warn(`${this.failureMessage}: ${String(error)}`);
      })
    );
    return this.chain;
  }

  /** Resolves once every append queued so far has been written or dropped. */
  flush(): Promise<void> {
    return this.chain;
  }

  private async write(entry: T): Promise<void> {
    const line = `${JSON.stringify(entry)}\n`;
    await mkdir(dirname(this.filePath), { recursive: true });
    const size = await stat(this.filePath).then(
      info => info.size,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return 0;
        throw error;
      }
    );
    // Only the one previous file is kept; the rename replaces any older one. On Windows a file
    // held open by another process cannot be renamed; keep appending rather than drop entries.
    if (size > 0 && size + Buffer.byteLength(line) > this.maxBytes) {
      await rename(this.filePath, this.rotatedPath).catch((error: NodeJS.ErrnoException) => {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code ?? '')) throw error;
      });
    }
    await appendFile(this.filePath, line, { encoding: 'utf8', mode: 0o600 });
  }
}
