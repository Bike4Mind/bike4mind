import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  configFolders,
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

let base: string;
let folder: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'protected-places-'));
  folder = placeForm(join(base, '.claude'));
  mkdirSync(join(base, '.claude'), { recursive: true });
  for (const name of RELEASED) mkdirSync(join(base, '.claude', name));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const at = (...parts: string[]) => protectedPlaceAt(folder, placeForm(join(base, '.claude', ...parts)));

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
    symlinkSync(join(base, '.claude', 'skills'), join(base, '.claude', 'alias'));
    expect(at('alias')).toBeDefined();
  });

  it('protects a file even when a folder of that name is expected elsewhere', () => {
    writeFileSync(join(base, '.claude', 'notes'), 'x');
    expect(at('notes')).toBeDefined();
  });

  it('names the config folder itself apart from its entries', () => {
    expect(isConfigFolder(folder, folder)).toBe(true);
    expect(protectedPlaceAt(folder, folder)).toBeUndefined();
  });

  it('reaches a protected entry from the folder, its parent, or inside an entry, not from working state', () => {
    expect(treeReachesProtected(folder, folder)).toBe(true);
    expect(treeReachesProtected(folder, placeForm(base))).toBe(true);
    expect(treeReachesProtected(folder, placeForm(join(base, '.claude', 'skills', 'x')))).toBe(true);
    expect(treeReachesProtected(folder, placeForm(join(base, '.claude', 'plans')))).toBe(false);
    expect(treeReachesProtected(folder, placeForm(join(base, '.claude', 'plans', 'x')))).toBe(false);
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

/**
 * The paths under the config folder that Desktop's own loaders read. A loader that starts reading a new path
 * fails here until the table covers it.
 */
describe('loader coverage', () => {
  const LOADED: ReadonlyArray<readonly [loader: string, path: readonly string[]]> = [
    ['user instructions (project/instructions.ts)', ['CLAUDE.md']],
    ['memory index (project/memory.ts)', ['projects', '-some-project', 'memory', 'MEMORY.md']],
    ['skills (skills/SkillCatalog.ts)', ['skills', 'a-skill', 'SKILL.md']],
    ['commands (skills/SkillCatalog.ts)', ['commands', 'review.md']],
    ['user settings (permissions/ClaudeCodeSettings.ts)', ['settings.json']],
    ['user local settings (permissions/ClaudeCodeSettings.ts)', ['settings.local.json']],
    ['agents (engine)', ['agents', 'reviewer.md']],
    ['hooks (engine)', ['hooks', 'pre.sh']],
    ['plugins (engine)', ['plugins', 'cache', 'p', 'plugin.json']],
    ['output styles (engine)', ['output-styles', 'terse.md']],
    ['rules (engine)', ['rules', 'style.md']],
    ['import target in the folder (project/instructions.ts)', ['extra-instructions.md']],
  ];

  it.each(LOADED)('covers %s', (_loader, path) => {
    expect(at(...path)).toBeDefined();
  });
});
