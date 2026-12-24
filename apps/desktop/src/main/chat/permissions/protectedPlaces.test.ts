import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLAUDE_CODE_TRANSCRIPTS_FOLDER } from '../../claudeImport/transcriptsFolder';
import { USER_SETTINGS_FILES } from './ClaudeCodeSettings';
import { USER_INSTRUCTION_FILE } from '../project/instructions';
import { MEMORY_PROJECTS_FOLDER } from '../project/memory';
import { COMMAND_DIRS } from '../skills/SkillCatalog';
import {
  configFolders,
  fitsSandboxedConfigFolder,
  inWorkingStateFolder,
  isCreatableWorkingState,
  isConfigFolder,
  placeForm,
  protectedPlaceAt,
  PROTECTED_PLACES,
  treeReachesProtected,
} from './protectedPlaces';

const FOLDERS = [
  'skills',
  'agents',
  'commands',
  'hooks',
  'plugins',
  'output-styles',
  'rules',
  'projects',
  'scheduled-tasks',
  'shell-snapshots',
  'sessions',
  'ide',
  'file-history',
  'daemon',
  'daemon-state',
];
const RELEASED = ['orchestrations', 'plans', 'todos', 'debug', 'statsig', 'a-skill-state'];

// Not `.claude`: the table functions take the folder as a parameter, and the Desktop sandbox does not allow
// removing a folder of that name, which the per-test cleanup does.
const CONFIG_FOLDER = '.config-fixture';

let base: string;
let folder: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'protected-places-'));
  folder = placeForm(join(base, CONFIG_FOLDER));
  mkdirSync(join(base, CONFIG_FOLDER), { recursive: true });
  for (const name of RELEASED) mkdirSync(join(base, CONFIG_FOLDER, name));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const at = (...parts: string[]) => protectedPlaceAt(folder, placeForm(join(base, CONFIG_FOLDER, ...parts)));

describe('the protected-places table', () => {
  it.each(FOLDERS)('protects %s and everything below it', name => {
    expect(at(name)).toBeDefined();
    expect(at(name, 'deep', 'file.md')).toBeDefined();
  });

  it.each([
    'settings.json',
    'settings.local.json',
    'CLAUDE.md',
    '.credentials.json',
    'keybindings.json',
    'anything.txt',
  ])('protects the file %s directly in the folder', name => {
    expect(at(name)).toBeDefined();
  });

  it.each(RELEASED)('releases working state below %s', name => {
    expect(at(name)).toBeUndefined();
    expect(at(name, 'state.json')).toBeUndefined();
    expect(at(name, 'a', 'b', 'c.json')).toBeUndefined();
  });

  it('protects a name directly in the folder that does not exist yet, and a link', () => {
    expect(at('brand-new')).toBeDefined();
    symlinkSync(join(base, CONFIG_FOLDER, 'skills'), join(base, CONFIG_FOLDER, 'alias'));
    expect(at('alias')).toBeDefined();
  });

  // Only the shell check releases a missing one, and only for the sandbox that can create it (shellTools.ts).
  it('protects the name of a working-state folder until the folder exists', () => {
    expect(at('todos')).toBeUndefined();
    rmSync(join(base, CONFIG_FOLDER, 'todos'), { recursive: true });
    for (const name of ['todos', 'Todos', 'todos-x']) expect(at(name)?.name, name).toEqual({ otherFiles: true });
  });

  it('protects a file even when a folder of that name is expected elsewhere', () => {
    writeFileSync(join(base, CONFIG_FOLDER, 'notes'), 'x');
    expect(at('notes')).toBeDefined();
  });

  it('names the config folder itself apart from its entries', () => {
    expect(isConfigFolder(folder, folder)).toBe(true);
    expect(protectedPlaceAt(folder, folder)).toBeUndefined();
  });

  it('reaches a protected entry from the folder, its parent, or inside an entry, not from working state', () => {
    expect(treeReachesProtected(folder, folder)).toBe(true);
    expect(treeReachesProtected(folder, placeForm(base))).toBe(true);
    expect(treeReachesProtected(folder, placeForm(join(base, CONFIG_FOLDER, 'skills', 'x')))).toBe(true);
    expect(treeReachesProtected(folder, placeForm(join(base, CONFIG_FOLDER, 'plans')))).toBe(false);
    expect(treeReachesProtected(folder, placeForm(join(base, CONFIG_FOLDER, 'plans', 'x')))).toBe(false);
    // `ls *` from the parent never names the dot folder.
    expect(treeReachesProtected(folder, placeForm(base), true)).toBe(false);
  });

  it('applies the same entries to a relocated config folder', () => {
    const relocated = join(base, 'elsewhere');
    expect(configFolders(base, { CLAUDE_CONFIG_DIR: relocated })).toEqual([join(base, '.claude'), relocated]);
  });

  it('gives every entry a loader and a kind', () => {
    for (const place of PROTECTED_PLACES) {
      expect(place.loader.length).toBeGreaterThan(0);
      expect(['code', 'permissions', 'instructions', 'credentials']).toContain(place.kind);
    }
  });
});

describe('inWorkingStateFolder', () => {
  const inside = (...parts: string[]) => inWorkingStateFolder(folder, placeForm(join(base, CONFIG_FOLDER, ...parts)));

  it('holds for a working-state folder, in any letter case, and below it', () => {
    expect(inside('orchestrations')).toBe(true);
    expect(inside('Orchestrations')).toBe(true);
    expect(inside('todos', 'a', 'b.json')).toBe(true);
  });

  it.each([['orchestrations-x'], ['orchestrations.'], ['todos '], ['plans'], ['settings.json'], ['skills', 'todos']])(
    'does not hold for %s',
    (...parts) => {
      expect(inside(...parts)).toBe(false);
    }
  );

  it('does not hold for the config folder itself or a path outside it', () => {
    expect(inWorkingStateFolder(folder, folder)).toBe(false);
    expect(inWorkingStateFolder(folder, placeForm(join(base, 'todos')))).toBe(false);
    expect(inWorkingStateFolder(folder, `${folder}-x/todos`)).toBe(false);
    // As long as the folder, so only the check that the path is inside it tells them apart.
    expect(inWorkingStateFolder(folder, `${folder.slice(0, -1)}z/todos`)).toBe(false);
  });
});

describe('what the sandbox can create in a config folder', () => {
  const at = (...parts: string[]) => placeForm(join(base, CONFIG_FOLDER, ...parts));
  const creatable = (...parts: string[]) => isCreatableWorkingState(folder, at(...parts));
  const onDisk = (name: string) => join(base, CONFIG_FOLDER, name);

  beforeEach(() => {
    for (const name of ['todos', 'orchestrations']) rmSync(onDisk(name), { recursive: true });
  });

  it('creates working state in a folder that is absent or real', () => {
    expect(creatable('todos', 'a')).toBe(true);
    mkdirSync(onDisk('todos'));
    expect(creatable('todos', 'a')).toBe(true);
  });

  it('creates nothing where the working-state folder is a file or a link, or below a Claude folder', () => {
    expect(creatable('todos', '.Claude', 'skills')).toBe(false);
    writeFileSync(onDisk('todos'), 'x');
    symlinkSync(join(base, 'nowhere'), onDisk('orchestrations'));
    expect(creatable('todos')).toBe(false);
    expect(creatable('orchestrations', 'a')).toBe(false);
  });

  it('fits a path under an existing folder, but not a new unlisted one', () => {
    expect(fitsSandboxedConfigFolder(folder, at('plans', 'a'))).toBe(true);
    expect(fitsSandboxedConfigFolder(folder, at('todos'))).toBe(true);
    expect(fitsSandboxedConfigFolder(folder, at('plans-new', 'sub'))).toBe(false);
  });
});

describe('names a file system treats as the same', () => {
  it.each(['skills.', 'skills ', 'Skills', 'SKILLS. ', 'local', 'LOCAL.', 'bin', 'node_modules', 'downloads'])(
    '%s is the protected folder of that name',
    name => {
      expect(at(name, 'x')).toBeDefined();
    }
  );
});

/**
 * The paths under the config folder that Desktop's own loaders read. A loader that starts reading a new path
 * fails here until the table covers it.
 */
describe('loader coverage', () => {
  const USER_COMMAND_DIRS = COMMAND_DIRS.filter(([root]) => root === '.claude').map(([, ...rest]) => rest);
  const LOADED: ReadonlyArray<readonly [loader: string, path: readonly string[]]> = [
    ['user instructions (project/instructions.ts)', [USER_INSTRUCTION_FILE]],
    ['memory index (project/memory.ts)', [MEMORY_PROJECTS_FOLDER, '-some-project', 'memory', 'MEMORY.md']],
    ['transcript import (claudeImport/ClaudeImportService.ts)', [CLAUDE_CODE_TRANSCRIPTS_FOLDER, 's', 'a.jsonl']],
    ...USER_COMMAND_DIRS.map(
      parts => [`commands and skills (skills/SkillCatalog.ts: ${parts.join('/')})`, [...parts, 'x', 'f.md']] as const
    ),
    ...USER_SETTINGS_FILES.map(file => [`user settings (permissions/ClaudeCodeSettings.ts: ${file})`, [file]] as const),
    // Read by the engine rather than by a Desktop loader, so there is no constant to derive them from.
    ['agents (engine)', ['agents', 'reviewer.md']],
    ['hooks (engine)', ['hooks', 'pre.sh']],
    ['plugins (engine)', ['plugins', 'cache', 'p', 'plugin.json']],
    ['output styles (engine)', ['output-styles', 'terse.md']],
    ['rules (engine)', ['rules', 'style.md']],
    ['import target in the folder (project/instructions.ts)', ['extra-instructions.md']],
  ];

  it('derives something from every Desktop loader', () => {
    expect(USER_COMMAND_DIRS.length).toBeGreaterThan(0);
    expect(USER_SETTINGS_FILES.length).toBeGreaterThan(0);
  });

  it.each(LOADED)('covers %s', (_loader, path) => {
    expect(at(...path)).toBeDefined();
  });
});
