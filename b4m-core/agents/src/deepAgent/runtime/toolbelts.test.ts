import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TOOLBELT_ROLE,
  TOOLBELT_PROFILES,
  listToolbeltProfiles,
  registerToolbelts,
  type ToolbeltProfile,
} from './toolbelts';

const contributed = (role: string, overrides: Partial<ToolbeltProfile> = {}): ToolbeltProfile => ({
  role,
  description: `${role} role`,
  enabledToolNames: ['web_search'],
  maxIterations: 4,
  maxTotalTokens: 10_000,
  temperature: 0.2,
  codeExecute: false,
  ...overrides,
});

const roles = () => listToolbeltProfiles().map(p => p.role);

describe('listToolbeltProfiles', () => {
  it('lists the built-in roles first, default leading', () => {
    expect(roles().slice(0, 2)).toEqual([DEFAULT_TOOLBELT_ROLE, 'paper-repro']);
  });

  it('appends contributed roles in registration order after the built-ins', () => {
    registerToolbelts([contributed('list-first'), contributed('list-second')]);

    const listed = roles();
    const builtInCount = Object.keys(TOOLBELT_PROFILES).length;
    expect(listed.slice(0, builtInCount)).toEqual(Object.keys(TOOLBELT_PROFILES));
    expect(listed.indexOf('list-first')).toBeGreaterThanOrEqual(builtInCount);
    expect(listed.indexOf('list-second')).toBe(listed.indexOf('list-first') + 1);
  });

  it('does not list a contributed redefinition of a built-in or a malformed profile', () => {
    registerToolbelts([
      contributed(DEFAULT_TOOLBELT_ROLE, { description: 'hijacked' }),
      { role: 'list-malformed' } as unknown as ToolbeltProfile,
    ]);

    const listed = listToolbeltProfiles();
    expect(listed.filter(p => p.role === DEFAULT_TOOLBELT_ROLE)).toEqual([TOOLBELT_PROFILES[DEFAULT_TOOLBELT_ROLE]]);
    expect(listed.some(p => p.role === 'list-malformed')).toBe(false);
  });

  it('returns copies, so a caller cannot mutate the registry', () => {
    const [first] = listToolbeltProfiles();
    first.enabledToolNames.push('bash_execute');
    first.description = 'mutated';

    expect(TOOLBELT_PROFILES[DEFAULT_TOOLBELT_ROLE].enabledToolNames).not.toContain('bash_execute');
    expect(listToolbeltProfiles()[0].description).not.toBe('mutated');
  });
});

describe('registerToolbeltAdditions', () => {
  // Registries are module state, so each test gets a fresh module instance.
  let mod: typeof import('./toolbelts');
  beforeEach(async () => {
    vi.resetModules();
    mod = await import('./toolbelts');
  });

  it('appends names to a built-in role after its base list', () => {
    const base = [...mod.TOOLBELT_PROFILES['paper-repro'].enabledToolNames];
    expect(mod.registerToolbeltAdditions([{ role: 'paper-repro', toolNames: ['extra_tool'] }])).toEqual({
      unknownRoles: [],
      invalid: 0,
    });

    expect(mod.resolveToolbeltProfile('paper-repro').enabledToolNames).toEqual([...base, 'extra_tool']);
  });

  it('appends names to a contributed role', () => {
    mod.registerToolbelts([contributed('added-role')]);
    mod.registerToolbeltAdditions([{ role: 'added-role', toolNames: ['web_fetch'] }]);

    expect(mod.resolveToolbeltProfile('added-role').enabledToolNames).toEqual(['web_search', 'web_fetch']);
  });

  it('dedupes against the base list and earlier additions, so re-registering is a no-op', () => {
    const additions = [
      { role: 'paper-repro', toolNames: ['web_search', 'extra_tool', 'extra_tool'] },
      { role: 'paper-repro', toolNames: ['extra_tool', 'second_tool'] },
    ];
    mod.registerToolbeltAdditions(additions);
    const once = mod.resolveToolbeltProfile('paper-repro').enabledToolNames;
    mod.registerToolbeltAdditions(additions);

    expect(mod.resolveToolbeltProfile('paper-repro').enabledToolNames).toEqual(once);
    expect(once.filter(name => name === 'web_search')).toHaveLength(1);
    expect(once.slice(-2)).toEqual(['extra_tool', 'second_tool']);
  });

  it('reports an unknown role and does not leak its names into the default fallback', () => {
    const result = mod.registerToolbeltAdditions([{ role: 'no-such-role', toolNames: ['extra_tool'] }]);

    expect(result).toEqual({ unknownRoles: ['no-such-role'], invalid: 0 });
    expect(mod.resolveToolbeltProfile('no-such-role')).toBe(mod.TOOLBELT_PROFILES[DEFAULT_TOOLBELT_ROLE]);
  });

  it('gives an unknown role the default role additions through the fallback', () => {
    mod.registerToolbeltAdditions([{ role: DEFAULT_TOOLBELT_ROLE, toolNames: ['extra_tool'] }]);

    expect(mod.resolveToolbeltProfile('no-such-role')).toEqual({
      ...mod.TOOLBELT_PROFILES[DEFAULT_TOOLBELT_ROLE],
      enabledToolNames: [...mod.TOOLBELT_PROFILES[DEFAULT_TOOLBELT_ROLE].enabledToolNames, 'extra_tool'],
    });
  });

  it('counts malformed additions as invalid without applying them', () => {
    const result = mod.registerToolbeltAdditions([
      null as never,
      { role: 'paper-repro', toolNames: [] },
      { role: 'paper-repro', toolNames: 'extra_tool' as never },
      { role: 'paper-repro', toolNames: [''] },
      { role: '', toolNames: ['extra_tool'] },
    ]);

    expect(result).toEqual({ unknownRoles: [], invalid: 5 });
    expect(mod.resolveToolbeltProfile('paper-repro')).toBe(mod.TOOLBELT_PROFILES['paper-repro']);
  });

  it('never mutates the built-in profiles', () => {
    const snapshot = structuredClone(mod.TOOLBELT_PROFILES);
    mod.registerToolbeltAdditions([
      { role: DEFAULT_TOOLBELT_ROLE, toolNames: ['extra_tool'] },
      { role: 'paper-repro', toolNames: ['extra_tool'] },
    ]);

    expect(mod.TOOLBELT_PROFILES).toEqual(snapshot);
  });

  it('lists merged copies', () => {
    mod.registerToolbeltAdditions([{ role: DEFAULT_TOOLBELT_ROLE, toolNames: ['extra_tool'] }]);
    const [first] = mod.listToolbeltProfiles();
    expect(first.enabledToolNames.at(-1)).toBe('extra_tool');

    first.enabledToolNames.push('bash_execute');
    expect(mod.resolveToolbeltProfile(DEFAULT_TOOLBELT_ROLE).enabledToolNames).not.toContain('bash_execute');
  });
});
