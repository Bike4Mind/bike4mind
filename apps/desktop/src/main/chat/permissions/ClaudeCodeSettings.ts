import { type FSWatcher, existsSync, unwatchFile, watch, watchFile } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { PermissionRuleLists } from '@shared/permissions';
import { z } from 'zod';
import { emptyLists } from './PermissionRuleStore';

export const MANAGED_SETTINGS_PATH = '/Library/Application Support/ClaudeCode/managed-settings.json';

export type ClaudeCodeScope = 'managed' | 'user' | 'project';

export interface ClaudeCodeFile {
  id: string;
  label: string;
  path: string;
  scope: ClaudeCodeScope;
  /** What a rule's leading `/` is relative to: the project for a project file, home for the user's. */
  root: string | null;
  status: 'loaded' | 'missing' | 'unreadable';
  /**
   * Set when a worktree borrows this file from its main checkout. Such a file never blocks a
   * session: unreadable, it is skipped, as the worktree has no copy that could be repaired.
   */
  mainCheckout?: string;
  lists: PermissionRuleLists;
  additionalDirectories: string[];
}

export interface ClaudeCodeSettingsOptions {
  home: string;
  managedPath?: string;
  logger: { warn(message: string): void };
  /** Called after a watched file changed and was read again. */
  onChange(): void;
  debounceMs?: number;
  /** The main checkout of a linked git worktree, or null for any other folder; see shellTools. */
  mainCheckoutOf?: (directory: string) => Promise<string | null>;
}

type FileSpec = Omit<ClaudeCodeFile, 'status' | 'lists' | 'additionalDirectories'>;

/** The settings files read from a `.claude` folder; the protected-places table must list them (protectedPlaces.test.ts). */
export const USER_SETTINGS_FILES = ['settings.json', 'settings.local.json'] as const;
const SETTINGS_NAMES = new Set<string>(USER_SETTINGS_FILES);

const settingsSchema = z.looseObject({
  permissions: z
    .looseObject({
      allow: z.array(z.string()).optional(),
      ask: z.array(z.string()).optional(),
      deny: z.array(z.string()).optional(),
      additionalDirectories: z.array(z.string()).optional(),
    })
    .optional(),
});

/**
 * Claude Code's settings files, read and never written.
 *
 * Read when the app starts (managed and user files) and when a project is first opened (its
 * `.claude/settings*.json`), then kept in memory: a tool call never reads a file. Each folder
 * holding one is watched, so an edit applies within the debounce without a restart; a folder
 * that does not exist yet is watched for from its parent.
 */
export class ClaudeCodeSettings {
  private readonly files = new Map<string, ClaudeCodeFile>();
  private readonly projects = new Map<string, Promise<void>>();
  /** Each loaded worktree's main checkout, resolved once when the worktree is first loaded. */
  private readonly mainCheckouts = new Map<string, string>();
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly polling = new Map<string, () => void>();
  private userLoaded: Promise<void> | null = null;
  private disposed = false;

  constructor(private readonly options: ClaudeCodeSettingsOptions) {}

  private get managedPath(): string {
    return this.options.managedPath ?? MANAGED_SETTINGS_PATH;
  }

  private userFiles(): FileSpec[] {
    const { home } = this.options;
    const folder = join(home, '.claude');
    return [
      {
        id: 'cc-managed',
        label: 'Claude Code managed',
        path: this.managedPath,
        scope: 'managed',
        root: dirname(this.managedPath),
      },
      {
        id: 'cc-user-local',
        label: 'Claude Code user (local)',
        path: join(folder, 'settings.local.json'),
        scope: 'user',
        root: home,
      },
      { id: 'cc-user', label: 'Claude Code user', path: join(folder, 'settings.json'), scope: 'user', root: home },
    ];
  }

  private projectFiles(project: string): FileSpec[] {
    const folder = join(project, '.claude');
    return [
      {
        id: `cc-project-local:${project}`,
        label: 'Claude Code project (local)',
        path: join(folder, 'settings.local.json'),
        scope: 'project',
        root: project,
      },
      {
        id: `cc-project:${project}`,
        label: 'Claude Code project',
        path: join(folder, 'settings.json'),
        scope: 'project',
        root: project,
      },
    ];
  }

  /**
   * A worktree's copies of its main checkout's files. `.claude/settings.local.json` is usually
   * gitignored, so a fresh worktree lacks it. The root stays the worktree, so a rule's leading `/`
   * names the worktree's own files, as it would had the file been copied in.
   */
  private mainCheckoutFiles(project: string): FileSpec[] {
    const main = this.mainCheckouts.get(project);
    if (!main) return [];
    const folder = join(main, '.claude');
    return [
      {
        id: `cc-project-local-main:${project}`,
        label: 'Claude Code project (local, main checkout)',
        path: join(folder, 'settings.local.json'),
        scope: 'project',
        root: project,
        mainCheckout: main,
      },
      {
        id: `cc-project-main:${project}`,
        label: 'Claude Code project (main checkout)',
        path: join(folder, 'settings.json'),
        scope: 'project',
        root: project,
        mainCheckout: main,
      },
    ];
  }

  private knownFiles(): FileSpec[] {
    return [
      ...this.userFiles(),
      ...[...this.projects.keys()].flatMap(project => [
        ...this.projectFiles(project),
        ...this.mainCheckoutFiles(project),
      ]),
    ];
  }

  loadUser(): Promise<void> {
    this.userLoaded ??= (async () => {
      await Promise.all(this.userFiles().map(file => this.read(file)));
      this.watchFolder(join(this.options.home, '.claude'));
      this.watchFolder(dirname(this.managedPath));
    })();
    return this.userLoaded;
  }

  /** Once per project folder per run; later calls wait on the first. */
  loadProject(project: string): Promise<void> {
    const key = resolve(project);
    let loading = this.projects.get(key);
    if (!loading) {
      loading = (async () => {
        const main = await this.options.mainCheckoutOf?.(key).catch(() => null);
        if (main && resolve(main) !== key) this.mainCheckouts.set(key, resolve(main));
        const files = [...this.projectFiles(key), ...this.mainCheckoutFiles(key)];
        await Promise.all(files.map(file => this.read(file)));
        this.watchFolder(join(key, '.claude'));
        const borrowed = this.mainCheckouts.get(key);
        if (borrowed) this.watchFolder(join(borrowed, '.claude'));
      })();
      this.projects.set(key, loading);
    }
    return loading;
  }

  /**
   * Highest precedence first: managed, the project's local and shared files, then the user's. A
   * worktree that lacks its own local or shared file takes the main checkout's in that slot; one
   * that has the file keeps its own.
   */
  filesFor(project: string | null): ClaudeCodeFile[] {
    const pick = (id: string) => this.files.get(id);
    const own = (id: string, borrowedId: string) => {
      const file = pick(id);
      const borrowed = pick(borrowedId);
      return file?.status === 'missing' && borrowed && borrowed.status !== 'missing' ? borrowed : file;
    };
    const key = project ? resolve(project) : null;
    return [
      pick('cc-managed'),
      ...(key
        ? [
            own(`cc-project-local:${key}`, `cc-project-local-main:${key}`),
            own(`cc-project:${key}`, `cc-project-main:${key}`),
          ]
        : []),
      pick('cc-user-local'),
      pick('cc-user'),
    ].filter((file): file is ClaudeCodeFile => !!file);
  }

  /** Every file read so far, user ones first, then each opened project's, without a worktree's shadowed borrowings. */
  allFiles(): ClaudeCodeFile[] {
    const user = this.filesFor(null);
    const projects = [...this.projects.keys()].flatMap(project =>
      this.filesFor(project).filter(file => file.scope === 'project')
    );
    return [...user, ...projects];
  }

  dispose(): void {
    this.disposed = true;
    for (const watcher of this.watchers.values()) watcher.close();
    for (const timer of this.timers.values()) clearTimeout(timer);
    for (const [path, listener] of this.polling) unwatchFile(path, listener);
    this.polling.clear();
    this.watchers.clear();
    this.timers.clear();
  }

  private async read(file: FileSpec): Promise<void> {
    let text: string;
    try {
      text = await readFile(file.path, 'utf8');
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
      if (!missing) this.options.logger.warn(`PERMISSIONS: could not read ${file.path}: ${String(error)}`);
      this.files.set(file.id, {
        ...file,
        status: missing ? 'missing' : 'unreadable',
        lists: emptyLists(),
        additionalDirectories: [],
      });
      return;
    }
    try {
      const permissions = settingsSchema.parse(JSON.parse(text)).permissions ?? {};
      this.files.set(file.id, {
        ...file,
        status: 'loaded',
        lists: { allow: permissions.allow ?? [], ask: permissions.ask ?? [], deny: permissions.deny ?? [] },
        additionalDirectories: permissions.additionalDirectories ?? [],
      });
    } catch {
      this.options.logger.warn(
        `PERMISSIONS: could not parse ${file.path}; permission rules unavailable until repaired`
      );
      this.files.set(file.id, { ...file, status: 'unreadable', lists: emptyLists(), additionalDirectories: [] });
    }
  }

  /**
   * Watch a folder for its settings files. A folder that is not there yet is watched for from its
   * parent, including a managed directory installed after the app started.
   */
  private watchFolder(folder: string): void {
    if (this.disposed) return;
    const parent = dirname(folder);
    const parentKey = `${folder}\x00parent`;
    // Keep the parent watch after creation: a folder watch follows the old inode when an
    // editor replaces the entire .claude directory, and would otherwise miss future edits.
    if (!this.watchers.has(parentKey) && existsSync(parent)) {
      this.listen(
        parent,
        name => name === basename(folder),
        async () => {
          this.watchers.get(folder)?.close();
          this.watchers.delete(folder);
          this.watchFolder(folder);
          await this.reloadFolder(folder);
        },
        parentKey
      );
    }
    if (this.watchers.has(folder) || !existsSync(folder)) return;
    this.listen(
      folder,
      name => SETTINGS_NAMES.has(name) || name === basename(this.managedPath),
      () => this.reloadFolder(folder)
    );
  }

  private listen(folder: string, relevant: (name: string) => boolean, reload: () => Promise<void>, key = folder): void {
    let watcher: FSWatcher;
    try {
      watcher = watch(folder, { persistent: false }, (_event, filename) => {
        if (filename && !relevant(filename.toString())) return;
        clearTimeout(this.timers.get(key));
        const timer = setTimeout(() => {
          this.timers.delete(key);
          if (this.disposed) return;
          void reload()
            .then(() => this.options.onChange())
            .catch(error => {
              this.options.logger.warn(`PERMISSIONS: could not reload ${folder}: ${String(error)}`);
            });
        }, this.options.debounceMs ?? 200);
        timer.unref?.();
        this.timers.set(key, timer);
      });
    } catch (error) {
      this.options.logger.warn(
        `PERMISSIONS: could not watch ${folder}: ${String(error)}; polling settings files instead`
      );
      this.pollKnownFiles();
      return;
    }
    watcher.on('error', error => {
      this.options.logger.warn(
        `PERMISSIONS: watch failed for ${folder}: ${String(error)}; polling settings files instead`
      );
      this.pollKnownFiles();
      watcher.close();
      this.watchers.delete(key);
    });
    this.watchers.set(key, watcher);
  }

  /** Native watches can fail (for example EMFILE); keep rule changes observable with stat polling. */
  private pollKnownFiles(): void {
    if (this.disposed) return;
    for (const { path } of this.knownFiles()) {
      if (this.polling.has(path)) continue;
      // Several worktrees of one repository read the same main checkout file, each under its own id.
      const listener = () => {
        if (this.disposed) return;
        void Promise.all(
          this.knownFiles()
            .filter(file => file.path === path)
            .map(file => this.read(file))
        )
          .then(() => this.options.onChange())
          .catch(error => {
            this.options.logger.warn(`PERMISSIONS: could not reload ${path}: ${String(error)}`);
          });
      };
      watchFile(path, { persistent: false, interval: 1000 }, listener);
      this.polling.set(path, listener);
    }
  }

  private async reloadFolder(folder: string): Promise<void> {
    await Promise.all(
      this.knownFiles()
        .filter(file => dirname(file.path) === folder)
        .map(file => this.read(file))
    );
  }
}
