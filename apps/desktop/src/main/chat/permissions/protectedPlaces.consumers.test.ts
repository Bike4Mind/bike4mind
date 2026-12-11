import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { permissionProtectedLocations } from '../protectedLocations';
import { buildProfile, buildProtectedOnlyProfile, protectionFor } from '../tools/sandbox';
import { shellApproval } from '../tools/shellTools';
import type { ToolContext } from '../tools/types';
import { CLAUDE_CODE_TOOLS, compileRule, parseRule, PermissionRuleSet } from './rules';
import {
  configFolderPlaces,
  homePlaces,
  MANAGED_FOLDERS,
  PROTECTED_PLACES,
  type ProtectedPlace,
} from './protectedPlaces';

vi.mock('../tools/userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('../tools/userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

/**
 * Every consumer of the protected-places table is run against every entry of it, so an entry added to the table
 * is checked on all of them, and a consumer that keeps a list of its own fails for the entry it lacks.
 */
const sampleName = (place: ProtectedPlace): string =>
  'exact' in place.name ? place.name.exact : 'prefix' in place.name ? `${place.name.prefix}-x` : 'some-new-file';

const RELEASED = ['orchestrations', 'plans', 'todos'];

let base: string;
let home: string;
let claude: string;
let context: ToolContext;
let rules: PermissionRuleSet;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'protected-consumers-')));
  home = join(base, 'home');
  claude = join(home, '.claude');
  for (const name of RELEASED) mkdirSync(join(claude, name), { recursive: true });
  for (const place of configFolderPlaces()) {
    if ('exact' in place.name) mkdirSync(join(claude, place.name.exact), { recursive: true });
  }
  vi.stubEnv('HOME', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', '');
  const userData = join(home, '.config', 'Bike4Mind');
  mkdirSync(userData, { recursive: true });
  const roots = permissionProtectedLocations(userData, home, join(base, 'managed'), { warn: () => {} }).roots();
  context = {
    roots: [home],
    workingDirectory: home,
    signal: new AbortController().signal,
    protectedPaths: [userData],
    uncoverablePaths: roots,
  };
  const parsed = parseRule('Edit', { native: true });
  if (!parsed.ok) throw new Error(parsed.reason);
  const edit = compileRule(parsed.rule, 'allow', { id: 'test', label: 'Test' }, { home, root: home, cwd: home });
  if (!edit) throw new Error('rule did not compile');
  rules = new PermissionRuleSet([edit], () => roots);
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

const entries = configFolderPlaces().map(place => [sampleName(place), place] as const);
const writeCodes = async (target: string): Promise<readonly string[]> =>
  (await shellApproval('bash_execute', { command: `echo x > "${target}"` }, context)).reasonCodes ?? [];
const editAllowed = (target: string): boolean =>
  rules.evaluate({ tool: CLAUDE_CODE_TOOLS.Edit.tools[0], paths: [target] }).decision === 'allow';

describe.each(entries)('the table entry %s', (name, place) => {
  const target = (): string => join(claude, name, 'f');

  it('is a protected write for the shell check', async () => {
    expect(await writeCodes('exact' in place.name || 'prefix' in place.name ? target() : join(claude, name))).toContain(
      'protected-location'
    );
  });

  it('is covered by no allow rule', () => {
    expect(editAllowed(join(claude, name))).toBe(false);
  });

  it('is denied by both sandbox profiles', () => {
    const named = 'prefix' in place.name ? place.name.prefix : name;
    const escaped = join(claude, named).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (const profile of [buildProfile([home], []), buildProtectedOnlyProfile([])]) {
      expect(profile, name).toMatch(
        'otherFiles' in place.name
          ? /\(deny file-write\* \(require-all \(regex #"\^[^"]*\[\.\]claude\/\[\^\/\]\+\$"\) \(vnode-type REGULAR-FILE\)\)\)/
          : new RegExp(`\\(deny (file-read\\* )?file-write\\* \\((subpath|prefix) "${escaped}"\\)\\)`)
      );
    }
  });

  it('is refused by the file tools exactly when the table says so', () => {
    const refused = protectionFor([join(claude, name, 'f'), join(claude, name)], 'write') !== undefined;
    expect(refused).toBe(place.refusedByFileTools);
  });
});

describe.each(RELEASED)('working state below %s', name => {
  it('is no protected write, and a rule covers it', async () => {
    const target = join(claude, name, 'state.json');
    expect(await writeCodes(target)).not.toContain('protected-location');
    expect(editAllowed(target)).toBe(true);
    for (const profile of [buildProfile([home], []), buildProtectedOnlyProfile([])]) {
      expect(profile).not.toContain(join(claude, name));
    }
  });
});

describe('the home entries', () => {
  it.each(homePlaces().map(place => [sampleName(place), place] as const))('%s', async name => {
    const target = join(home, name);
    expect(await writeCodes(target)).toContain('protected-location');
    for (const profile of [buildProfile([home], []), buildProtectedOnlyProfile([])]) {
      expect(profile).toContain(`"${join(home, '.claude.json')}"`);
    }
  });

  it('covers every scope of the table', () => {
    expect(new Set(PROTECTED_PLACES.map(place => place.scope))).toEqual(new Set(['app', 'managed', 'project', 'home']));
  });
});

describe('the folder itself and recursive writes', () => {
  it.each(['rm -rf ~/.claude', 'mv ~/.claude ~/old-claude', 'cp -r x ~/.claude/', 'ln -s x ~/.claude'])(
    'asks for %s',
    async command => {
      const prompt = await shellApproval('bash_execute', { command }, context);
      expect(prompt.reasonCodes ?? []).toContain('protected-location');
    }
  );
});

describe('the guard profile covers the whole table', () => {
  const profile = (): string => buildProtectedOnlyProfile([join(home, '.config', 'Bike4Mind')]);

  it.each(
    PROTECTED_PLACES.map(place => [`${place.scope}:${place.anchor}:${JSON.stringify(place.name)}`, place] as const)
  )('write-denies %s', (_label, place) => {
    const text = profile();
    if (place.anchor === 'app') {
      expect(text).toContain(`(deny file-write* (subpath "${join(home, '.config', 'Bike4Mind')}"))`);
    } else if (place.anchor === 'managed') {
      for (const folder of MANAGED_FOLDERS) expect(text).toContain(`(deny file-write* (subpath "${folder}"))`);
    } else if (place.anchor === 'project') {
      expect(text).toContain('/\\.claude/settings[^/]*$');
    } else if (place.anchor === 'home') {
      expect(text).toContain(`(prefix "${join(home, '.claude.json')}")`);
    } else {
      const named = 'otherFiles' in place.name ? '[^/]+$' : join(claude, sampleName(place).replace(/-x$/, ''));
      expect(text).toContain(named);
    }
  });
});
