import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { formatKnownHostsLine, parseKnownHostsLine, type KnownHostsLine } from './hostKeyCapture';

/** Writes this module makes; tests swap it to see every path written. */
export type KnownHostsFs = Pick<typeof fs, 'readFile' | 'writeFile' | 'rename' | 'mkdir' | 'rm'>;

/** A host key the user confirmed in Desktop, kept for the host `hostId`. */
export type DesktopKnownHost = KnownHostsLine & { hostId: string };

/** Ends each line Desktop writes; tells its own lines apart and which host each belongs to. */
const TAG_PREFIX = 'b4m-desktop-host=';
const HOST_ID = /^[A-Za-z0-9_-]{1,128}$/;

function formatLine(entry: DesktopKnownHost): string {
  if (!HOST_ID.test(entry.hostId)) throw new Error('Not a host id');
  const line = formatKnownHostsLine(entry);
  if (!parseKnownHostsLine(line)) throw new Error('Not a host key Desktop can record');
  return `${line} ${TAG_PREFIX}${entry.hostId}`;
}

function parseLine(line: string): DesktopKnownHost | null {
  const [name, keyType, publicKey, tag, ...rest] = line.trim().split(/\s+/);
  if (rest.length > 0 || !tag?.startsWith(TAG_PREFIX)) return null;
  const entry = { hostId: tag.slice(TAG_PREFIX.length), name, keyType, publicKey };
  try {
    formatLine(entry);
    return entry;
  } catch {
    return null;
  }
}

/** Desktop's own known_hosts, in userData beside `hosts.json`: the host keys the user trusted in Desktop. */
export const KNOWN_HOSTS_FILE_NAME = 'known_hosts';

/**
 * The host keys the user trusted in Desktop, in a known_hosts file of Desktop's own (userData),
 * which ssh reads beside the user's files (hostKeyOptions) and never writes: ssh runs with
 * StrictHostKeyChecking=yes, and only this class writes the file, owner-only and atomically.
 * The user's own known_hosts files are never opened for writing.
 *
 * Names are stored in plain text rather than hashed so a host's lines can be found and removed
 * exactly; each line carries the hostId it was trusted for, so removing one host leaves another
 * host's key for the same name alone.
 */
export class DesktopKnownHosts {
  // Serialised so two changes never interleave a read and a rename.
  private writes: Promise<unknown> = Promise.resolve();

  constructor(
    readonly path: string,
    private readonly fileSystem: KnownHostsFs = fs
  ) {}

  async entries(): Promise<DesktopKnownHost[]> {
    return (await this.lines()).flatMap(line => parseLine(line) ?? []);
  }

  private async lines(): Promise<string[]> {
    let text: string;
    try {
      text = await this.fileSystem.readFile(this.path, 'utf8');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
      throw error;
    }
    return text.split('\n').filter(line => line !== '');
  }

  /** Records `entry`; a line already recorded for the same host, name and key is not repeated. */
  async add(entry: DesktopKnownHost): Promise<void> {
    const line = formatLine(entry);
    return this.change(entries => {
      const same = entries.some(existing => formatLine(existing) === line);
      return same ? entries : [...entries, entry];
    });
  }

  /** Forgets every key trusted for `hostId`; a later add of that machine asks again. */
  removeHost(hostId: string): Promise<void> {
    return this.change(entries => entries.filter(entry => entry.hostId !== hostId));
  }

  /** Moves `from`'s keys to `to`, when two hosts turn out to be one machine. */
  moveHost(from: string, to: string): Promise<void> {
    return this.change(entries => entries.map(entry => (entry.hostId === from ? { ...entry, hostId: to } : entry)));
  }

  /**
   * Writes `entry` alone to a file of its own beside this one, for one ssh run to check the
   * machine's key against before anything is recorded (see HostKeyTrust); `discard` removes it.
   */
  async stage(entry: KnownHostsLine): Promise<{ path: string; discard(): Promise<void> }> {
    const line = formatLine({ ...entry, hostId: 'staged' });
    const path = join(dirname(this.path), `known_hosts.staged-${randomUUID()}`);
    await this.fileSystem.mkdir(dirname(path), { recursive: true });
    await this.fileSystem.writeFile(path, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
    return { path, discard: () => this.fileSystem.rm(path, { force: true }) };
  }

  /**
   * Rewrites the file with `apply`'s result in place of Desktop's own lines. A line it did not
   * write (a hand edit, a comment) is kept as it was, at the top.
   */
  private change(apply: (entries: DesktopKnownHost[]) => DesktopKnownHost[]): Promise<void> {
    const next = this.writes.then(async () => {
      const lines = await this.lines();
      const entries = lines.flatMap(line => parseLine(line) ?? []);
      const changed = apply(entries);
      if (changed === entries) return;
      const foreign = lines.filter(line => parseLine(line) === null);
      await this.fileSystem.mkdir(dirname(this.path), { recursive: true });
      const temporary = `${this.path}.${randomUUID()}.tmp`;
      const text = [...foreign, ...changed.map(formatLine)].join('\n');
      await this.fileSystem.writeFile(temporary, text === '' ? '' : `${text}\n`, { encoding: 'utf8', mode: 0o600 });
      await this.fileSystem.rename(temporary, this.path);
    });
    this.writes = next.catch(() => undefined);
    return next;
  }
}
