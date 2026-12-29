import { lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { claudeConfigDirectory } from '../skills/claudeConfigDirectory';
import { guardForm, guardFormWithin } from '../tools/paths';

/**
 * The one table of protected places: locations whose content changes how Claude or Desktop behaves when it is
 * loaded, so a write there always asks, in every mode, and no saved rule covers it. The shell check
 * (shellTools.ts), rule coverage (rules.ts), the file tools' refusals and both sandbox profiles (sandbox.ts)
 * all read this table; none keeps a list of its own. A folder of Claude's config directory that is not listed
 * (`orchestrations`, `plans`, `todos`, a skill's own state) is working state and follows the ordinary write rules.
 *
 * Must stay in sync with the paths Desktop's own loaders read (see `loader`), which protectedPlaces.test.ts
 * enumerates against this table.
 */

export type PlaceScope = 'app' | 'home' | 'managed' | 'project';

/** What loading the place does: runs code, grants permissions, feeds the prompt, or holds a secret. */
export type PlaceKind = 'code' | 'permissions' | 'instructions' | 'credentials';

/** Where the entry's name is looked up. */
type Anchor =
  /** Desktop's own data folder. */
  | 'app'
  /** The managed settings folders. */
  | 'managed'
  /** A Claude config folder: `~/.claude`, and the folder `CLAUDE_CONFIG_DIR` names. */
  | 'config'
  /** The user's home folder, beside `~/.claude`. */
  | 'home'
  /** A folder of any project: the entry's `folder` (`.claude` or `.bike4mind`), or the project root when it has none. */
  | 'project';

/** How the entry's name is matched; whatever it matches is protected with everything below it. */
type Name =
  | { exact: string }
  | { prefix: string }
  /** Every file directly in the folder not matched by another entry; see `protectedPlaceAt`. */
  | { otherFiles: true }
  /** The anchor itself, whole. */
  | { whole: true };

export type ProtectedPlace = {
  scope: PlaceScope;
  anchor: Anchor;
  name: Name;
  kind: PlaceKind;
  /** Whether a read is allowed; an unreadable place also holds a secret. */
  readable: boolean;
  /** For a `project` entry: the dot folder its name sits in; the project root itself when absent. */
  folder?: typeof CLAUDE_FOLDER_NAME | typeof BIKE4MIND_FOLDER_NAME;
  /** What reads it: the code or engine feature that makes writing it matter. */
  loader: string;
  /** Whether the file tools refuse a write whatever was granted (sandbox.ts `protectionFor`). */
  refusedByFileTools: boolean;
  /**
   * Whether an agent CLI (`claude`, `codex`) writes it in normal operation without it being settings, permissions
   * or code. Only the engine variant of the protected-paths profile leaves these writable (sandbox.ts); the shell
   * check and rule coverage ignore it.
   */
  engineState: boolean;
};

const CLAUDE_CODE = 'the Claude Code engine';
const SKILL_CATALOG = 'Desktop skill catalog';

/** The name every project's and config folder's Claude folder goes by. */
export const CLAUDE_FOLDER_NAME = '.claude';
/** The folder of a project that holds Bike4Mind's own commands. */
export const BIKE4MIND_FOLDER_NAME = '.bike4mind';

/**
 * Entries of a project's `.claude` folder that the engine or Desktop loads as instructions or runs as code. They
 * are asked about, not refused: editing a project skill is ordinary work, but it changes what Claude loads next.
 */
const PROJECT_CLAUDE_FOLDERS = [
  { name: 'hooks', kind: 'code', loader: CLAUDE_CODE },
  { name: 'skills', kind: 'instructions', loader: SKILL_CATALOG },
  { name: 'commands', kind: 'instructions', loader: SKILL_CATALOG },
  { name: 'agents', kind: 'instructions', loader: CLAUDE_CODE },
  { name: 'output-styles', kind: 'instructions', loader: CLAUDE_CODE },
] as const;

const projectEntry = (
  folder: typeof CLAUDE_FOLDER_NAME | typeof BIKE4MIND_FOLDER_NAME | undefined,
  name: Name,
  rest: { kind: PlaceKind; loader: string }
): ProtectedPlace => ({
  scope: 'project',
  anchor: 'project',
  ...(folder ? { folder } : {}),
  name,
  readable: true,
  refusedByFileTools: false,
  engineState: false,
  ...rest,
});

const configEntry = (name: Name, rest: Omit<ProtectedPlace, 'scope' | 'anchor' | 'name'>): ProtectedPlace => ({
  scope: 'home',
  anchor: 'config',
  name,
  ...rest,
});

export const PROTECTED_PLACES: readonly ProtectedPlace[] = [
  {
    scope: 'app',
    anchor: 'app',
    name: { whole: true },
    kind: 'credentials',
    readable: false,
    loader: 'Desktop',
    refusedByFileTools: true,
    engineState: false,
  },
  {
    scope: 'managed',
    anchor: 'managed',
    name: { whole: true },
    kind: 'permissions',
    readable: true,
    loader: CLAUDE_CODE,
    refusedByFileTools: true,
    engineState: false,
  },
  {
    scope: 'project',
    anchor: 'project',
    folder: CLAUDE_FOLDER_NAME,
    name: { prefix: 'settings' },
    kind: 'permissions',
    readable: true,
    loader: CLAUDE_CODE,
    refusedByFileTools: true,
    engineState: false,
  },
  ...PROJECT_CLAUDE_FOLDERS.map(({ name, ...rest }) => projectEntry(CLAUDE_FOLDER_NAME, { exact: name }, rest)),
  projectEntry(BIKE4MIND_FOLDER_NAME, { exact: 'commands' }, { kind: 'instructions', loader: SKILL_CATALOG }),
  // A prefix, so its backups and the temporary copy of an atomic write are covered too.
  projectEntry(undefined, { prefix: '.mcp.json' }, { kind: 'code', loader: CLAUDE_CODE }),
  {
    scope: 'home',
    anchor: 'home',
    name: { prefix: '.claude.json' },
    kind: 'credentials',
    readable: false,
    loader: CLAUDE_CODE,
    refusedByFileTools: true,
    engineState: true,
  },
  configEntry(
    { exact: '.credentials.json' },
    { kind: 'credentials', readable: false, loader: CLAUDE_CODE, refusedByFileTools: true, engineState: false }
  ),
  // Unreadable as well as unwritable: its `env` is where API keys and exporter auth headers go.
  configEntry(
    { prefix: 'settings' },
    {
      kind: 'permissions',
      readable: false,
      loader: 'Desktop and the Claude Code engine',
      refusedByFileTools: true,
      engineState: false,
    }
  ),
  configEntry(
    { prefix: 'remote-settings' },
    {
      kind: 'permissions',
      readable: true,
      loader: 'Desktop and the Claude Code engine',
      refusedByFileTools: true,
      engineState: false,
    }
  ),
  configEntry(
    { prefix: 'policy-limits' },
    { kind: 'permissions', readable: true, loader: CLAUDE_CODE, refusedByFileTools: true, engineState: false }
  ),
  configEntry(
    { prefix: 'statusline' },
    { kind: 'code', readable: true, loader: CLAUDE_CODE, refusedByFileTools: true, engineState: false }
  ),
  configEntry(
    { exact: 'CLAUDE.md' },
    {
      kind: 'instructions',
      readable: true,
      loader: 'Desktop and the Claude Code engine',
      refusedByFileTools: false,
      engineState: false,
    }
  ),
  configEntry(
    { exact: 'keybindings.json' },
    { kind: 'instructions', readable: true, loader: CLAUDE_CODE, refusedByFileTools: false, engineState: false }
  ),
  configEntry(
    { otherFiles: true },
    {
      kind: 'instructions',
      readable: true,
      loader: 'Desktop and the Claude Code engine (CLAUDE.md, keybindings)',
      refusedByFileTools: false,
      engineState: true,
    }
  ),
  configEntry(
    { exact: 'skills' },
    {
      kind: 'instructions',
      readable: true,
      loader: 'Desktop skill catalog',
      refusedByFileTools: false,
      engineState: false,
    }
  ),
  configEntry(
    { exact: 'commands' },
    {
      kind: 'instructions',
      readable: true,
      loader: 'Desktop skill catalog',
      refusedByFileTools: false,
      engineState: false,
    }
  ),
  configEntry(
    { exact: 'agents' },
    { kind: 'instructions', readable: true, loader: CLAUDE_CODE, refusedByFileTools: false, engineState: false }
  ),
  configEntry(
    { exact: 'output-styles' },
    { kind: 'instructions', readable: true, loader: CLAUDE_CODE, refusedByFileTools: false, engineState: false }
  ),
  configEntry(
    { exact: 'rules' },
    { kind: 'instructions', readable: true, loader: CLAUDE_CODE, refusedByFileTools: false, engineState: false }
  ),
  // The memory index is loaded at session start and transcripts are resumed.
  configEntry(
    { exact: 'projects' },
    {
      kind: 'instructions',
      readable: true,
      loader: 'Desktop memory and the Claude Code engine',
      refusedByFileTools: true,
      engineState: true,
    }
  ),
  configEntry(
    { exact: 'file-history' },
    { kind: 'instructions', readable: true, loader: CLAUDE_CODE, refusedByFileTools: false, engineState: true }
  ),
  configEntry(
    { exact: 'hooks' },
    { kind: 'code', readable: true, loader: CLAUDE_CODE, refusedByFileTools: true, engineState: false }
  ),
  // Folders that hold programs the engine or a shell starts: the installed CLI, helper binaries, its packages and downloaded builds.
  ...['local', 'bin', 'node_modules', 'downloads'].map(folder =>
    configEntry(
      { exact: folder },
      { kind: 'code', readable: true, loader: CLAUDE_CODE, refusedByFileTools: false, engineState: false }
    )
  ),
  configEntry(
    { exact: 'plugins' },
    { kind: 'code', readable: true, loader: CLAUDE_CODE, refusedByFileTools: true, engineState: false }
  ),
  configEntry(
    { exact: 'scheduled-tasks' },
    { kind: 'code', readable: true, loader: CLAUDE_CODE, refusedByFileTools: false, engineState: false }
  ),
  configEntry(
    { exact: 'shell-snapshots' },
    { kind: 'code', readable: true, loader: CLAUDE_CODE, refusedByFileTools: false, engineState: true }
  ),
  configEntry(
    { exact: 'ide' },
    { kind: 'code', readable: true, loader: CLAUDE_CODE, refusedByFileTools: false, engineState: true }
  ),
  configEntry(
    { exact: 'sessions' },
    { kind: 'credentials', readable: false, loader: CLAUDE_CODE, refusedByFileTools: true, engineState: true }
  ),
  configEntry(
    { prefix: 'daemon' },
    { kind: 'credentials', readable: false, loader: CLAUDE_CODE, refusedByFileTools: true, engineState: true }
  ),
];

/** The managed settings folders, which a managed policy owns. */
export const MANAGED_FOLDERS: readonly string[] = ['/Library/Application Support/ClaudeCode', '/etc/claude-code'];

/** A root of a protected tree, or a Claude config folder whose entries `PROTECTED_PLACES` lists. */
export type ProtectedRoot = string | { readonly configFolder: string };

export const configFolderRoot = (configFolder: string): ProtectedRoot => ({ configFolder });

/** The roots a list holds: whole protected trees, and the config folders matched entry by entry. */
export function splitRoots(roots: readonly ProtectedRoot[]): { trees: string[]; configFolders: string[] } {
  const trees: string[] = [];
  const configFolders: string[] = [];
  for (const root of roots) {
    if (typeof root === 'string') trees.push(root);
    else configFolders.push(root.configFolder);
  }
  return { trees, configFolders };
}

/** The Claude config folders on this machine: `~/.claude`, and the one `CLAUDE_CONFIG_DIR` relocates it to. */
export function configFolders(userHome: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return [...new Set([join(userHome, '.claude'), claudeConfigDirectory(env, userHome)])];
}

/** Whether `candidate` is a folder (not a link) in the file system; false when it is missing. */
export function isRealFolder(candidate: string): boolean {
  try {
    return lstatSync(candidate, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch {
    return false;
  }
}

const segmentsBelow = (folder: string, path: string): string[] =>
  path.slice(folder.length).replace(/^\/+/, '').split('/');

function isAbsentOrRealFolder(candidate: string): boolean {
  try {
    return lstatSync(candidate, { throwIfNoEntry: false })?.isDirectory() !== false;
  } catch {
    return false;
  }
}

/** Whether the sandbox can create `path` as working state of the config folder `folder`, both in guard form. */
export function isCreatableWorkingState(folder: string, path: string): boolean {
  if (!inWorkingStateFolder(folder, path)) return false;
  const segments = segmentsBelow(folder, path);
  if (segments.some(segment => segment.toLowerCase() === CLAUDE_FOLDER_NAME)) return false;
  return isAbsentOrRealFolder(join(folder, segments[0]));
}

/** Whether `path` is outside `folder`, is creatable working state of it, or lies in an existing real folder of it. */
export function fitsSandboxedConfigFolder(folder: string, path: string): boolean {
  if (path === folder || !guardFormWithin(folder, path)) return true;
  return isCreatableWorkingState(folder, path) || isRealFolder(join(folder, segmentsBelow(folder, path)[0]));
}

const homeEntries = (kind: 'config' | 'home'): ProtectedPlace[] =>
  PROTECTED_PLACES.filter(place => place.scope === 'home' && place.anchor === kind);

/** A name as a file system compares it: a trailing dot or space is dropped on some systems, and case is ignored. */
const comparable = (segment: string): string => segment.replace(/[. ]+$/, '').toLowerCase();

const named = (name: Name, segment: string): boolean => {
  const lower = comparable(segment);
  return 'exact' in name
    ? lower === comparable(name.exact)
    : 'prefix' in name
      ? lower.startsWith(name.prefix.toLowerCase())
      : false;
};

/**
 * The table entry that protects `path` within the config folder `folder`, both in guard form: the entry named by
 * the first component below the folder, or `otherFiles` for a name directly in the folder that no entry names and
 * that is not an existing real folder (a file, a link, or a name not created yet: a new file in the folder is
 * protected, a new folder is made by creating it and its contents follow the ordinary rules). Undefined for the
 * folder itself, for working state below an unlisted folder, and for a path outside the folder. A missing
 * working-state folder is an `otherFiles` name like any other: only the shell check releases it (shellTools.ts
 * `reachesProtected`), for a call that runs in the sandbox that can create it.
 */
export function protectedPlaceAt(folder: string, path: string): ProtectedPlace | undefined {
  if (path === folder || !guardFormWithin(folder, path)) return undefined;
  const below = path.slice(folder.length).replace(/^\/+/, '');
  const [first, ...rest] = below.split('/');
  const entries = homeEntries('config');
  const listed = entries.find(place => named(place.name, first));
  if (listed) return listed;
  if (rest.some(segment => segment !== '')) return undefined;
  if (isRealFolder(path)) return undefined;
  return entries.find(place => 'otherFiles' in place.name);
}

/**
 * The folders of a Claude config folder that hold only an agent's working state, which a command may write. A
 * name is added only when nothing loads it as code, settings or instructions; every other folder of the config
 * folder, listed in the table or not, keeps the ordinary rules. A table entry for one of these names wins in the
 * shell check and in the Seatbelt profile, which puts its denies after these allowances. The bubblewrap profile
 * reopens every name here without reading the table (sandbox.ts `configFolderMounts`), so a name added to the table
 * must also be removed from this list.
 *
 * - `orchestrations`: not read by the agent CLI at all; only the user's own tooling reads it, as notes.
 * - `todos`: state the agent CLI writes and clears itself, and does not load back as instructions.
 */
export const CLAUDE_WORKING_STATE_FOLDERS: readonly string[] = ['orchestrations', 'todos'];

/**
 * Whether `path` is a working-state folder of the config folder `folder` or lies below one, both in guard form.
 * `path` must already have `..` resolved; `placeForm` does not do it. Links are not followed. This compares names
 * only, exactly but in any letter case, as the Seatbelt profile does: a trailing dot or space names another entry.
 */
export function inWorkingStateFolder(folder: string, path: string): boolean {
  if (path === folder || !guardFormWithin(folder, path)) return false;
  const [first] = path.slice(folder.length).replace(/^\/+/, '').split('/');
  return CLAUDE_WORKING_STATE_FOLDERS.includes(first.toLowerCase());
}

/** Whether `path` is the config folder itself, which may not be deleted, renamed, moved or linked. */
export const isConfigFolder = (folder: string, path: string): boolean => path.replace(/\/+$/, '') === folder;

/**
 * Whether a write that reaches everything under `target` (a glob, a recursive command, a tree rewrite) reaches a
 * protected place of the config folder `folder`, all in guard form: `target` is the folder or above it, or lies
 * within a protected entry. `dotless` when only names without a leading dot are reached directly under `target`.
 */
export function treeReachesProtected(folder: string, target: string, dotless = false): boolean {
  if (guardFormWithin(target, folder)) {
    return !dotless || !folder.slice(target.length).replace(/^\/+/, '').startsWith('.');
  }
  return protectedPlaceAt(folder, target) !== undefined;
}

/** `path` in guard form, trailing separators dropped. */
export const placeForm = (path: string): string => guardForm(path).replace(/\/+$/, '') || '/';

const projectSettingsPrefix = (): string => {
  const entry = PROTECTED_PLACES.find(
    place => place.anchor === 'project' && place.refusedByFileTools && 'prefix' in place.name
  );
  if (!entry || !('prefix' in entry.name)) throw new Error('The protected-places table has no project settings entry.');
  return entry.name.prefix;
};

const SETTINGS_PATH = new RegExp(`(^|[\\\\/])\\.claude[\\\\/]${projectSettingsPrefix()}[^\\\\/]*$`, 'i');

/** Whether `path` is a `.claude/settings*` file of any folder, which grants permissions and hooks; any case, either separator. */
export const isProjectSettingsPath = (path: string): boolean => SETTINGS_PATH.test(path);

/** The name prefix of a project's protected settings files, for the sandbox profile's `isProjectSettingsPath` match. */
export const projectSettingsNamePrefix = projectSettingsPrefix;

/** The project entries that are asked about rather than refused, for the sandbox profiles' path rules. */
export const projectLoadedPlaces = (): readonly ProtectedPlace[] =>
  PROTECTED_PLACES.filter(place => place.anchor === 'project' && !place.refusedByFileTools);

export const projectDotFolders = (): string[] => [
  ...new Set(PROTECTED_PLACES.flatMap(place => (place.anchor === 'project' && place.folder ? [place.folder] : []))),
];

const escapedForRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const LOADED_PATH = new RegExp(
  projectLoadedPlaces()
    .map(place => {
      const name = 'exact' in place.name ? place.name.exact : 'prefix' in place.name ? place.name.prefix : '';
      const folder = place.folder ? `${escapedForRegex(place.folder)}[\\\\/]` : '';
      const end = 'exact' in place.name ? '([\\\\/]|$)' : '[^\\\\/]*$';
      return `(^|[\\\\/])${folder}${escapedForRegex(name)}${end}`;
    })
    .join('|'),
  'i'
);

/**
 * Whether `path` is a project place that changes what Claude loads or runs next time (`.mcp.json`, `.claude/hooks`,
 * `.claude/{skills,commands,agents,output-styles}`, `.bike4mind/commands`) in any folder; any case, either separator.
 */
export const isProjectLoadedPath = (path: string): boolean => LOADED_PATH.test(path);

/**
 * Whether `path` names a project's `.claude` folder, or another dot folder that holds a protected project place
 * (`.bike4mind`), itself: replacing or renaming it as a whole replaces what is in it.
 */
export const isClaudeFolderPath = (path: string): boolean =>
  new RegExp(`[\\\\/](${projectDotFolders().map(escapedForRegex).join('|')})[\\\\/]*$`, 'i').test(path);

/** The entries the sandbox profiles and the file tools turn into path rules, for one config folder. */
export const configFolderPlaces = (): readonly ProtectedPlace[] => homeEntries('config');

/** The entries that sit beside the config folder, in the user's home. */
export const homePlaces = (): readonly ProtectedPlace[] => homeEntries('home');

/** Whole-tree places of one scope. */
export const wholePlaces = (scope: 'app' | 'managed'): ProtectedPlace | undefined =>
  PROTECTED_PLACES.find(place => place.scope === scope && 'whole' in place.name);

export const projectPlace = (): ProtectedPlace | undefined =>
  PROTECTED_PLACES.find(place => place.anchor === 'project');

const NAMES_LOADED_PLACE = new RegExp(
  projectLoadedPlaces()
    .map(place => {
      const name = 'exact' in place.name ? place.name.exact : 'prefix' in place.name ? place.name.prefix : '';
      return `${place.folder ? `${escapedForRegex(place.folder)}[\\\\/]` : ''}${escapedForRegex(name)}`;
    })
    .join('|'),
  'i'
);

/** Whether shell text names a project place Claude loads or runs next time, for a command the scan could not read. */
export const namesLoadedPlace = (text: string): boolean => NAMES_LOADED_PLACE.test(text.replace(/["'\\]/g, ''));

/**
 * The entries of `writes` that are real writes. A copy to `dest` also lists `dest/<name>`, in case `dest` is a
 * folder; that entry counts only when `dest` is one, or cannot be looked at (then it is assumed to be).
 */
export function realWrites(writes: readonly string[]): string[] {
  const intoFolder = (path: string): boolean => {
    const parent = dirname(path);
    if (!writes.includes(parent)) return true;
    try {
      return lstatSync(parent, { throwIfNoEntry: false })?.isDirectory() ?? false;
    } catch {
      return true;
    }
  };
  return writes.filter(intoFolder);
}

/** The file names directly in a project's root that the table lists (`.mcp.json`), as their prefixes. */
export const projectRootFileNames = (): string[] =>
  projectLoadedPlaces().flatMap(place =>
    place.folder === undefined && 'prefix' in place.name ? [place.name.prefix] : []
  );
