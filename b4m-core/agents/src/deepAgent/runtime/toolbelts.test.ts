import { describe, expect, it } from 'vitest';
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
