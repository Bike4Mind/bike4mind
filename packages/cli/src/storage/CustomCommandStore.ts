import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import type { CustomCommand } from './types.js';
import { parseCommandFile, extractCommandName } from '../utils/commandParser.js';
import { findMarkdownFiles } from '../utils/findMarkdownFiles.js';
import { RemoteSkillSource } from './RemoteSkillSource.js';
import { isReservedCommandName } from '../config/commands.js';
import { logger } from '../utils/Logger.js';
import { frontmatterHasSourceStamp } from '@bike4mind/common';

/**
 * Store for managing custom slash commands
 * Discovers and loads commands from both global and project directories
 * Supports both .bike4mind/commands/ and .claude/commands/ and .claude/skills/ directories
 */
export interface CustomCommandStoreOptions {
  /** Optional remote source - when present, fetches skills from B4M web and
   *  merges them with the lowest precedence (local files always win on name
   *  collision). When omitted, the store is local-only. */
  remoteSource?: RemoteSkillSource;
  /** Parsed files kept across stores by a long-lived caller, so an unchanged file is neither
   *  re-parsed nor re-warned about on every scan. Keyed by file path. */
  fileCache?: Map<string, CachedCommandFile>;
  /** The Claude Code config folder whose commands/ and skills/ are global (Claude Code's own
   *  CLAUDE_CONFIG_DIR). Defaults to ~/.claude. */
  claudeConfigDirectory?: string;
}

/** One file's parse, valid while its mtime and size hold. `command` is null when it was skipped.
 *  Rejected reads or parses are evicted so a transient failure can recover on the next scan. */
export interface CachedCommandFile {
  source: 'global' | 'project';
  mtimeMs: number;
  size: number;
  command: CustomCommand | null;
  pending?: Promise<CustomCommand | null>;
}

/** The global command and skill folders, in load order (a later folder wins a name clash). */
export function globalCommandDirectories(home: string, claudeConfigDirectory?: string): string[] {
  const claudeDirectory = claudeConfigDirectory ?? path.join(home, '.claude');
  return [
    path.join(home, '.bike4mind', 'commands'),
    path.join(claudeDirectory, 'commands'),
    path.join(claudeDirectory, 'skills'),
  ];
}

export class CustomCommandStore {
  private commands: Map<string, CustomCommand> = new Map();
  private globalCommandsDirs: string[];
  private projectCommandsDirs: string[];
  private projectRoot: string;
  private remoteSource?: RemoteSkillSource;
  private fileCache?: Map<string, CachedCommandFile>;
  // Live feature/plugin command names, injected once the FeatureModuleRegistry is
  // built (post-bootstrap). Lets the load gate reject a project command that
  // shadows a runtime plugin command, not just the static reserved set.
  private getFeatureCommandNames?: () => ReadonlySet<string>;
  /**
   * Whether the project root is trusted. When false, project command/skill
   * directories are NOT scanned (folder-trust gate) - only global and remote
   * skills load. Defaults FALSE (fail-safe): a caller that forgets
   * `setProjectTrusted` gets the safe posture, never a silent trust of repo skills.
   */
  private projectTrusted = false;

  constructor(projectRoot?: string, options: CustomCommandStoreOptions = {}) {
    this.remoteSource = options.remoteSource;
    this.fileCache = options.fileCache;
    const home = os.homedir();
    const root = projectRoot || process.cwd();
    this.projectRoot = root;

    // Global commands directories (loaded first, later directories override earlier)
    // Supports Bike4Mind commands, Claude Code commands, and Claude Code skills
    this.globalCommandsDirs = globalCommandDirectories(home, options.claudeConfigDirectory);

    // Project commands directories (loaded second, override global with same name)
    // Supports Bike4Mind commands, Claude Code commands, and Claude Code skills
    this.projectCommandsDirs = [
      path.join(root, '.bike4mind', 'commands'),
      path.join(root, '.claude', 'commands'),
      path.join(root, '.claude', 'skills'),
    ];
  }

  /**
   * Loads all custom commands from both global and project directories, then
   * layers B4M-web remote skills on top (only where names aren't already taken
   * by a local file). Local always wins - `mergeRemoteCommands()` is the
   * single source of truth for the precedence rule.
   */
  async loadCommands(): Promise<void> {
    this.commands.clear();

    // Load global commands first (bike4mind, then claude).
    for (const dir of this.globalCommandsDirs) {
      await this.loadCommandsFromDirectory(dir, 'global');
    }

    // Load project commands - these override global via map replacement. Loaded
    // ONLY for a trusted project root (folder-trust gate).
    if (this.projectTrusted) {
      for (const dir of this.projectCommandsDirs) {
        await this.loadCommandsFromDirectory(dir, 'project');
      }
    }

    // Fill in remote skills under any name not already taken by a local file.
    // No-op when no remote source is wired (constructor-time local-only use,
    // or unauthenticated CLIs).
    await this.mergeRemoteCommands();
  }

  /**
   * Attach (or replace) the remote skill source after construction. The CLI
   * boots without an `ApiClient` (auth happens later in the startup flow), so
   * the production wiring builds the source post-auth and calls
   * `mergeRemoteCommands()` here to layer remote skills in.
   */
  setRemoteSource(source: RemoteSkillSource | undefined): void {
    this.remoteSource = source;
  }

  /**
   * Wire the live feature/plugin command-name source. The registry is built
   * after the initial `loadCommands()`, so the caller also runs
   * `pruneReservedProjectCommands()` afterward to drop any project command that
   * loaded (pre-registry) under a name that is now a runtime plugin command.
   */
  setReservedNameSource(getNames: () => ReadonlySet<string>): void {
    this.getFeatureCommandNames = getNames;
  }

  /**
   * Remove project commands whose name is now reserved by a runtime plugin
   * command. Idempotent; a no-op until `setReservedNameSource` is wired.
   */
  pruneReservedProjectCommands(): void {
    if (!this.getFeatureCommandNames) return;
    const featureNames = this.getFeatureCommandNames();
    for (const [name, cmd] of this.commands) {
      if (cmd.source === 'project' && isReservedCommandName(name, featureNames)) {
        this.commands.delete(name);
        console.warn(`Ignoring project command "${name}": name is reserved (built-in or feature command)`);
      }
    }
  }

  /**
   * Set whether the project root is trusted. When false, `loadCommands()` skips
   * the project command/skill directories. Call before `loadCommands()`.
   */
  setProjectTrusted(trusted: boolean): void {
    this.projectTrusted = trusted;
  }

  /**
   * Fetch remote skills and merge them into the loaded map under any name
   * not already taken by a local file. The sole precedence-enforcement path -
   * `loadCommands()` calls this after the local scans, and the production CLI
   * also calls it directly post-auth (once an `ApiClient` exists).
   *
   * No-op when no remote source is wired. Errors are swallowed; remote skills
   * are a productivity boost, not a critical path.
   */
  async mergeRemoteCommands(): Promise<void> {
    if (!this.remoteSource) return;
    try {
      const remoteSkills = await this.remoteSource.fetchSkills();
      for (const skill of remoteSkills) {
        // Local always wins - only add remote entries whose name isn't taken.
        if (!this.commands.has(skill.name)) {
          this.commands.set(skill.name, skill);
        }
      }
    } catch (error) {
      if (process.env.BIKE4MIND_CLI_DEBUG) {
        console.warn(
          '[CustomCommandStore] remote skill merge failed:',
          error instanceof Error ? error.message : String(error)
        );
      }
    }
  }

  /**
   * Reload ONLY the remote skill set, bypassing the on-disk cache. Used by a
   * future `/commands:reload-remote` handler that wants a fresh fetch without
   * re-scanning the local filesystem.
   */
  async reloadRemoteCommands(): Promise<void> {
    if (!this.remoteSource) return;
    await this.remoteSource.clearCache();
    // Drop existing remote entries so a server-side delete is reflected here.
    for (const [name, cmd] of this.commands) {
      if (cmd.source === 'remote') this.commands.delete(name);
    }
    await this.mergeRemoteCommands();
  }

  /**
   * Recursively scans a directory for .md files and loads them as commands. A
   * folder holding SKILL.md yields that one skill; its other Markdown is not a command.
   *
   * @param directory - Directory to scan
   * @param source - Source identifier ('global' or 'project')
   */
  private async loadCommandsFromDirectory(directory: string, source: 'global' | 'project'): Promise<void> {
    try {
      const stats = await fs.stat(directory);
      if (!stats.isDirectory()) {
        return;
      }

      // Project dirs live inside the (untrusted) clone: refuse a symlink whose
      // target escapes the project root. Global dirs stay unconstrained.
      const commandFiles = await findMarkdownFiles(directory, source === 'project' ? this.projectRoot : undefined, {
        skipHiddenDirectories: true,
        stopAtSkillFile: true,
      });

      for (const filePath of commandFiles) {
        try {
          await this.loadCommandFile(filePath, source);
        } catch (error) {
          console.warn(
            `Failed to load command from ${filePath}:`,
            error instanceof Error ? error.message : String(error)
          );
        }
      }
    } catch (error) {
      // Silently ignore missing directories (ENOENT)
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(
          `Error accessing ${source} commands directory ${directory}:`,
          error instanceof Error ? error.message : String(error)
        );
      }
    }
  }

  /**
   * Loads a single command file
   *
   * @param filePath - Full path to the command file
   * @param source - Source identifier ('global' or 'project')
   */
  private async loadCommandFile(filePath: string, source: 'global' | 'project'): Promise<void> {
    const filename = path.basename(filePath);
    const isSkillFile = filename.toLowerCase() === 'skill.md';

    // Claude Code skills use SKILL.md with the parent directory as the command name
    // Regular commands use the filename (without .md extension) as the command name
    const commandName = isSkillFile ? this.extractSkillName(filePath) : extractCommandName(filename);

    if (!commandName) {
      console.warn(`Invalid command filename: ${filename} (must end with .md and have valid name)`);
      return;
    }

    // A project file lives in the (untrusted) clone: it may not claim a reserved
    // name (a built-in or feature command) or it would shadow that command at
    // dispatch. Global files are the user's own and stay unconstrained; remote
    // skills are filtered at fetch time in RemoteSkillSource.
    if (source === 'project' && isReservedCommandName(commandName, this.getFeatureCommandNames?.())) {
      console.warn(`Ignoring project command "${commandName}": name is reserved (built-in or feature command)`);
      return;
    }

    const command = this.fileCache
      ? await this.parseCached(filePath, commandName, source, isSkillFile)
      : await this.parseFile(filePath, commandName, source, isSkillFile);
    if (!command) return;

    // Since global commands load first, later commands (from project directories
    // or later global directories) naturally override earlier ones by simply
    // replacing the map entry
    this.commands.set(commandName, command);
  }

  private async parseFile(
    filePath: string,
    commandName: string,
    source: 'global' | 'project',
    isSkillFile: boolean
  ): Promise<CustomCommand | null> {
    const fileContent = await fs.readFile(filePath, 'utf-8');

    // A SKILL.md exported from Bike4Mind is a Claude Code copy of an account skill. Loading it here
    // would run market text as a trusted local command and shadow the account copy (local wins).
    if (isSkillFile && frontmatterHasSourceStamp(fileContent)) {
      logger.debug(`Skipping ${filePath}: exported from Bike4Mind; the account skill is used instead`);
      return null;
    }

    return parseCommandFile(fileContent, filePath, commandName, source);
  }

  private async parseCached(
    filePath: string,
    commandName: string,
    source: 'global' | 'project',
    isSkillFile: boolean
  ): Promise<CustomCommand | null> {
    const cache = this.fileCache!;
    const stats = await fs.stat(filePath);
    const cached = cache.get(filePath);
    if (cached && cached.source === source && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
      return cached.pending ?? cached.command;
    }
    const entry: CachedCommandFile = { source, mtimeMs: stats.mtimeMs, size: stats.size, command: null };
    const parsing = this.parseFile(filePath, commandName, source, isSkillFile);
    // Other stores share this cache; an unfinished parse is not a skipped file.
    entry.pending = parsing.catch(() => null);
    cache.set(filePath, entry);
    try {
      entry.command = await parsing;
    } catch (error) {
      // A newer scan may already own this path after a file edit; leave its result intact.
      if (cache.get(filePath) === entry) cache.delete(filePath);
      throw error;
    } finally {
      delete entry.pending;
    }
    return entry.command;
  }

  /**
   * Extracts skill name from a SKILL.md file path
   * Uses the parent directory name as the skill name
   *
   * @param filePath - Full path to the SKILL.md file
   * @returns Skill name or null if invalid
   */
  private extractSkillName(filePath: string): string | null {
    const parentDir = path.basename(path.dirname(filePath));
    // Exclude the root 'skills' directory itself
    return parentDir && parentDir !== 'skills' ? parentDir : null;
  }

  /**
   * Gets a command by name
   *
   * @param name - Command name
   * @returns CustomCommand if found, undefined otherwise
   */
  getCommand(name: string): CustomCommand | undefined {
    return this.commands.get(name);
  }

  /**
   * Resolve a command for model-reachable execution (the `skill` tool). Unlike
   * getCommand, this refuses any command whose name is currently reserved by a
   * built-in or live feature/plugin command - the same gate `mergeCommands`
   * applies at dispatch - so no execution path can run a repo-planted `project`
   * (or `remote`) command that shadows a plugin, even when the load-time prune
   * ran against a stale registry (e.g. a plugin enabled after boot). Reads the
   * live reserved-name source on each call, falling back to the static reserved
   * set before the registry is wired.
   */
  getModelReachableCommand(name: string): CustomCommand | undefined {
    if (isReservedCommandName(name, this.getFeatureCommandNames?.())) return undefined;
    return this.commands.get(name);
  }

  /**
   * Gets all loaded commands
   *
   * @returns Array of all custom commands
   */
  getAllCommands(): CustomCommand[] {
    return Array.from(this.commands.values());
  }

  /**
   * All commands the model may invoke: the loaded set minus any whose name is
   * currently reserved (a built-in or live feature/plugin command). The plural
   * mirror of getModelReachableCommand - feed it to the skills-prompt builder so
   * the model is never advertised a `global`/`remote` skill that shadows a plugin
   * and would be refused at the dispatch chokepoint (display matches dispatch).
   */
  getModelReachableCommands(): CustomCommand[] {
    return this.getAllCommands().filter(cmd => !isReservedCommandName(cmd.name, this.getFeatureCommandNames?.()));
  }

  /**
   * Gets commands filtered by source
   *
   * @param source - Filter by 'global' or 'project'
   * @returns Array of commands from the specified source
   */
  getCommandsBySource(source: CustomCommand['source']): CustomCommand[] {
    return this.getAllCommands().filter(cmd => cmd.source === source);
  }

  /**
   * Checks if a command name exists
   *
   * @param name - Command name to check
   * @returns true if command exists
   */
  hasCommand(name: string): boolean {
    return this.commands.has(name);
  }

  /**
   * Gets the number of loaded commands
   *
   * @returns Number of custom commands
   */
  getCommandCount(): number {
    return this.commands.size;
  }

  /**
   * Reloads all commands from directories
   * Useful for the /commands:reload command
   */
  async reloadCommands(): Promise<void> {
    await this.loadCommands();
  }

  /**
   * Creates a new command file from a template
   *
   * @param name - Command name
   * @param isGlobal - If true, creates in global directory, otherwise project directory
   * @returns Path to the created file
   */
  async createCommandFile(name: string, isGlobal: boolean = false): Promise<string> {
    const targetDir = isGlobal ? this.globalCommandsDirs[0] : this.projectCommandsDirs[0];
    const filePath = path.join(targetDir, `${name}.md`);

    // Check if file already exists
    const fileExists = await fs.access(filePath).then(
      () => true,
      () => false
    );
    if (fileExists) {
      throw new Error(`Command file already exists: ${filePath}`);
    }

    await fs.mkdir(targetDir, { recursive: true });

    const template = `---
description: ${name} command
argument-hint: [args]
---

# ${name}

Replace this with your command template.

You can use:
- $ARGUMENTS for all arguments
- $1, $2, etc. for positional arguments
- @filename for file references
`;

    await fs.writeFile(filePath, template, 'utf-8');

    return filePath;
  }
}
