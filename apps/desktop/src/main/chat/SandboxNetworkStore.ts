import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import type { SandboxNetworkListScope, SandboxNetworkSettings } from '@shared/chat';
import { registerProtectedWrite } from './tools/sandbox';
import { DEFAULT_ALLOWED_HOSTS, discoverRemoteHosts, validateHostInput } from './tools/sandboxHosts';
import type { AllowedHost } from './tools/sandboxProxy';

export const SANDBOX_NETWORK_FILE = 'sandbox-network.json';

type Stored = { enabled?: boolean; user: string[]; projects: Record<string, string[]> };

const EMPTY: Stored = { user: [], projects: {} };

function validHosts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const hosts = value.flatMap(entry => {
    const checked = typeof entry === 'string' ? validateHostInput(entry) : null;
    return checked?.ok ? [checked.host] : [];
  });
  return [...new Set(hosts)];
}

/** A project's list key: the absolute path with `.`, `..` and any trailing separator removed. */
export function projectKey(path: string): string {
  return resolve(path);
}

function parse(raw: unknown): Stored {
  if (typeof raw !== 'object' || raw === null) return { ...EMPTY, projects: {} };
  const record = raw as Record<string, unknown>;
  const projects: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  if (typeof record.projects === 'object' && record.projects !== null && !Array.isArray(record.projects)) {
    for (const [path, hosts] of Object.entries(record.projects)) {
      if (!isAbsolute(path)) continue;
      const key = projectKey(path);
      const merged = validHosts([...(projects[key] ?? []), ...(Array.isArray(hosts) ? hosts : [])]);
      if (merged.length > 0) projects[key] = merged;
    }
  }
  return {
    ...(typeof record.enabled === 'boolean' ? { enabled: record.enabled } : {}),
    user: validHosts(record.user),
    projects,
  };
}

/**
 * The sandbox network allowlist additions (docs/sandbox-network-design.md 4.3): a list for every project and
 * one per project path, plus the `sandboxNetwork` preference. Only the main process writes this file, and the
 * profiles in tools/sandbox.ts deny writes to it. A file that cannot be read or parsed counts as empty, so a
 * damaged file never adds a host; the next write replaces it.
 */
export class SandboxNetworkStore {
  private cache: Stored | null = null;
  private loading: Promise<Stored> | null = null;
  private writing: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly filePath: string,
    /** Whether this build is a prerelease: the default for `sandboxNetwork`. */
    private readonly prerelease: boolean,
    private readonly discover: (project: string) => Promise<string[]> = discoverRemoteHosts
  ) {
    // The profiles in tools/sandbox.ts deny every command writes to this file; only this class changes it.
    registerProtectedWrite(filePath);
  }

  /** One read at a time: a second caller shares it, so a late parse can never replace a newer write. */
  private load(): Promise<Stored> {
    if (this.cache) return Promise.resolve(this.cache);
    this.loading ??= readFile(this.filePath, 'utf8')
      .then(raw => parse(JSON.parse(raw)))
      .catch(() => parse(null))
      .then(stored => {
        this.cache ??= stored;
        this.loading = null;
        return this.cache;
      });
    return this.loading;
  }

  private async save(next: Stored): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, this.filePath);
    this.cache = next;
  }

  /** Reads, changes and writes one at a time, so two changes in flight cannot overwrite each other. */
  private update(change: (current: Stored) => Stored): Promise<void> {
    const run = this.writing.then(async () => this.save(change(await this.load())));
    this.writing = run.catch(() => undefined);
    return run;
  }

  /** The user's explicit choice, else on in a prerelease build and off on stable. */
  async enabled(): Promise<boolean> {
    return (await this.load()).enabled ?? this.prerelease;
  }

  /** `null` returns to the build's default. */
  async setEnabled(enabled: boolean | null): Promise<void> {
    await this.update(({ enabled: _previous, ...rest }) => ({ ...rest, ...(enabled === null ? {} : { enabled }) }));
  }

  /** What the proxy matches for a project: the defaults, the project's remotes, then both added lists. */
  async effectiveAllowlist(rawProject?: string): Promise<AllowedHost[]> {
    const project = rawProject && projectKey(rawProject);
    const stored = await this.load();
    const remotes = project ? await this.discover(project) : [];
    const added = [...stored.user, ...(project ? (stored.projects[project] ?? []) : [])];
    const hosts = [...remotes, ...added].map(host => ({ host }));
    return [...DEFAULT_ALLOWED_HOSTS, ...hosts];
  }

  async add(scope: SandboxNetworkListScope, input: string, rawProject?: string): Promise<SandboxNetworkSettings> {
    const checked = validateHostInput(input);
    if (!checked.ok) throw new Error(checked.reason);
    const project = rawProject && projectKey(rawProject);
    await this.update(current =>
      this.withList(current, scope, project, hosts => [...new Set([...hosts, checked.host])])
    );
    return this.settings();
  }

  async remove(scope: SandboxNetworkListScope, host: string, rawProject?: string): Promise<SandboxNetworkSettings> {
    const project = rawProject && projectKey(rawProject);
    const checked = validateHostInput(host);
    const target = checked.ok ? checked.host : host;
    await this.update(current =>
      this.withList(current, scope, project, hosts => hosts.filter(entry => entry !== target))
    );
    return this.settings();
  }

  private withList(
    current: Stored,
    scope: SandboxNetworkListScope,
    project: string | undefined,
    change: (hosts: string[]) => string[]
  ): Stored {
    if (scope === 'user') return { ...current, user: change(current.user) };
    if (!project) throw new Error('A project is needed for a project list.');
    const projects = { ...current.projects, [project]: change(current.projects[project] ?? []) };
    if (projects[project].length === 0) delete projects[project];
    return { ...current, projects };
  }

  /** Everything the Settings section shows. */
  async settings(): Promise<SandboxNetworkSettings> {
    const stored = await this.load();
    return {
      enabled: await this.enabled(),
      explicit: stored.enabled !== undefined,
      defaults: DEFAULT_ALLOWED_HOSTS.map(entry => entry.host),
      user: stored.user,
      projects: Object.entries(stored.projects).map(([project, hosts]) => ({ project, hosts })),
    };
  }
}
